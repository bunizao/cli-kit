import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

import { CliError } from "./errors.js";
import type { Theme, Tone } from "./theme.js";

let yamlStringify: ((value: unknown) => string) | undefined;
function stringifyYaml(value: unknown): string {
  yamlStringify ??= (createRequire(import.meta.url)("yaml") as typeof import("yaml")).stringify;
  return yamlStringify(value);
}

export type OutputFormat = "table" | "json" | "yaml";

export interface FormatOptions {
  readonly json?: boolean;
  readonly yaml?: boolean;
  readonly table?: boolean;
  readonly fields?: string;
}

export function resolveFormat(options: FormatOptions, isTty: boolean): OutputFormat {
  const selected = [options.json && "json", options.yaml && "yaml", options.table && "table"].filter(Boolean);
  if (selected.length > 1) {
    throw new CliError("usage", "--json, --yaml, and --table are mutually exclusive.");
  }
  return (selected[0] as OutputFormat | undefined) ?? (isTty ? "table" : "json");
}

/** The format a command will use, read from raw argv before Commander has parsed anything. */
export function formatFromArgv(argv: readonly string[], isTty: boolean): OutputFormat {
  const end = argv.indexOf("--");
  const tokens = new Set(end === -1 ? argv : argv.slice(0, end));
  try {
    return resolveFormat({ json: tokens.has("--json"), yaml: tokens.has("--yaml"), table: tokens.has("--table") }, isTty);
  } catch {
    return isTty ? "table" : "json";
  }
}

export function render(
  value: unknown,
  options: {
    format: OutputFormat;
    fields?: readonly string[];
    columns?: readonly [string, string][];
    /** Terminal width the table has to fit into. Omitted means unlimited. */
    width?: number;
    /** Indent JSON. Readable on a terminal, wasted bytes in a pipe. */
    pretty?: boolean;
    /** Colour the table: dim headers, the first column as a key, status-like columns by tone. */
    theme?: Theme;
    /** The caller's own status words, when the shared vocabulary would misread them. */
    tones?: Readonly<Record<string, Tone>>;
  },
): string {
  const filtered = options.fields?.length ? selectFields(value, options.fields) : value;
  if (options.format === "json") {
    return `${options.pretty === false ? JSON.stringify(filtered) : JSON.stringify(filtered, null, 2)}\n`;
  }
  if (options.format === "yaml") return stringifyYaml(filtered);
  return renderTable(filtered, options.columns, options.width, options.theme, options.tones);
}

export async function writeOutput(text: string, options: { output?: string }): Promise<void> {
  if (options.output) {
    await writeFile(options.output, text, "utf8");
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => finish(error);
    const finish = (error?: NodeJS.ErrnoException | null) => {
      process.stdout.off("error", onError);
      if (!error || error.code === "EPIPE") resolve();
      else reject(error);
    };
    process.stdout.once("error", onError);
    process.stdout.write(text, finish);
  });
}

function selectFields(value: unknown, fields: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => selectFields(item, fields));
  if (!isRecord(value)) return value;
  const picked: Record<string, unknown> = {};
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] as string;
    if (field in value) {
      Object.defineProperty(picked, field, { value: value[field], enumerable: true, configurable: true, writable: true });
    }
  }
  return picked;
}

/** Narrower than this and a column carries no information, so overflow is the lesser evil. */
const MIN_COLUMN = 8;
const GAP = "  ";

/** Columns whose cells are status words rather than names, so their colour carries meaning. */
const STATUS_COLUMN = /status|state|type|kind|category|grade|role|due/iu;

function renderTable(value: unknown, columns?: readonly [string, string][], width?: number, theme?: Theme, tones?: Readonly<Record<string, Tone>>): string {
  const rows = Array.isArray(value) ? value : [value];
  if (rows.length === 0) return "";
  if (!rows.every(isRecord)) return `${rows.map(String).join("\n")}\n`;

  const selected = columns ?? columnsOf(rows);
  const colCount = selected.length;
  const keyPaths = new Array<readonly string[] | null>(colCount);
  const keys = new Array<string>(colCount);
  const labels = new Array<string>(colCount);
  const natural = new Array<number>(colCount);
  const isStatusCol = new Array<boolean>(colCount);

  for (let c = 0; c < colCount; c += 1) {
    const [key, label] = selected[c] as [string, string];
    keys[c] = key;
    labels[c] = label;
    keyPaths[c] = key.includes(".") ? key.split(".") : null;
    natural[c] = label.length;
    isStatusCol[c] = theme !== undefined && c > 0 && STATUS_COLUMN.test(key);
  }

  const rowCount = rows.length;
  const values = new Array<string[] | undefined>(rowCount);
  for (let r = 0; r < rowCount; r += 1) {
    if (!(r in rows)) continue;
    const row = rows[r] as Record<string, unknown>;
    const cells = new Array<string>(colCount);
    for (let c = 0; c < colCount; c += 1) {
      const cell = formatCell(valueAt(row, keys[c] as string, keyPaths[c] ?? null));
      cells[c] = cell;
      if (cell.length > (natural[c] as number)) natural[c] = cell.length;
    }
    values[r] = cells;
  }

  const widths = fitWidths(natural, width);
  const lastCol = colCount - 1;
  // Padding is measured on the plain text; colour is wrapped around the padded cell afterwards.
  const renderLine = (cells: readonly string[], mode: 0 | 1 | 2): string => {
    let line = "";
    for (let c = 0; c < colCount; c += 1) {
      if (c > 0) line += GAP;
      const w = widths[c] ?? 0;
      const cell = cells[c] as string;
      const fitted = w > 0 && cell.length > w ? `${cell.slice(0, w - 1)}…` : cell;
      const padded = c === lastCol ? fitted : fitted.padEnd(w);
      if (mode === 1 && theme) {
        line += theme.dim(padded);
      } else if (mode === 2 && theme) {
        line += c === 0 ? theme.key(padded) : isStatusCol[c] ? theme.status(padded, tones) : padded;
      } else {
        line += padded;
      }
    }
    return line.trimEnd();
  };

  const out = new Array<string>(rowCount + 1);
  out[0] = renderLine(labels, theme ? 1 : 0);
  const bodyMode = theme ? 2 : 0;
  for (let r = 0; r < rowCount; r += 1) {
    const cells = values[r];
    out[r + 1] = cells ? renderLine(cells, bodyMode) : "";
  }
  return `${out.join("\n")}\n`;
}

/** A column key may reach into a nested object, as "unit.code". */
function valueAt(row: Record<string, unknown>, key: string, path: readonly string[] | null): unknown {
  if (key in row) return row[key];
  if (!path) return undefined;
  let current: unknown = row;
  for (let index = 0; index < path.length; index += 1) {
    if (!isRecord(current)) return undefined;
    current = current[path[index] as string];
  }
  return current;
}

/**
 * Every key any row has, in the order the rows introduce them. Taking the keys of
 * the first row alone drops whatever that row happened to leave out, which is a
 * silent hole in the table for anyone who omits empty fields.
 */
function columnsOf(rows: readonly Record<string, unknown>[]): readonly [string, string][] {
  const keys = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    if (!(i in rows)) continue;
    const row = rows[i];
    if (isRecord(row)) for (const key of Object.keys(row)) keys.add(key);
  }
  return [...keys].map((key) => [key, key]);
}

/**
 * Shave the widest column a character at a time until the table fits. Truncation is
 * visible; dropping a column is not, so columns are kept even when the budget runs out.
 */
function fitWidths(natural: readonly number[], width?: number): number[] {
  const widths = [...natural];
  const n = widths.length;
  if (!width || width <= 0 || n === 0) return widths;
  const budget = width - GAP.length * (n - 1);
  let total = 0;
  for (let i = 0; i < n; i += 1) total += widths[i] as number;
  let excess = total - budget;
  if (excess <= 0) return widths;

  // Water-fill exact equivalent of shaving the widest column (lowest index on ties) 1 char at a time, in O(C log C).
  const order = Array.from({ length: n }, (_, index) => index).sort(
    (a, b) => (widths[b] as number) - (widths[a] as number) || a - b,
  );
  let appliedPrefix = 0;
  let appliedLevel = 0;
  let rem = 0;
  for (let k = 0; k < n && excess > 0; k += 1) {
    const hi = widths[order[k] as number] as number;
    if (hi <= MIN_COLUMN) break;
    const nextVal = k + 1 < n ? (widths[order[k + 1] as number] as number) : MIN_COLUMN;
    const lo = nextVal > MIN_COLUMN ? nextVal : MIN_COLUMN;
    if (hi === lo) continue;
    const count = k + 1;
    const canShave = (hi - lo) * count;
    if (excess >= canShave) {
      appliedPrefix = count;
      appliedLevel = lo;
      rem = 0;
      excess -= canShave;
    } else {
      const q = Math.floor(excess / count);
      rem = excess % count;
      appliedPrefix = count;
      appliedLevel = hi - q;
      excess = 0;
    }
  }
  if (appliedPrefix > 0) {
    if (rem === 0) {
      for (let j = 0; j < appliedPrefix; j += 1) widths[order[j] as number] = appliedLevel;
    } else {
      const top = order.slice(0, appliedPrefix).sort((a, b) => a - b);
      for (let j = 0; j < appliedPrefix; j += 1) {
        widths[top[j] as number] = appliedLevel - (j < rem ? 1 : 0);
      }
    }
  }
  return widths;
}

/** A cell is one line of a table, so nested values are flattened rather than dumped as JSON. */
function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(formatCell).filter(Boolean).join(", ");
  if (isRecord(value)) {
    return Object.entries(value)
      .filter(([, item]) => item !== null && item !== undefined && item !== "")
      .map(([key, item]) => `${key}=${formatCell(item)}`)
      .join(" ");
  }
  return String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
