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
    /** Interpret `fields` / `excludeFields` as dot-separated paths instead of literal top-level keys. */
    fieldPaths?: boolean;
    /** Explicit fields (or dot-paths when `fieldPaths` is true) to omit from output. */
    excludeFields?: readonly string[];
    columns?: readonly [string, string][];
    /** Terminal width the table has to fit into. Omitted means unlimited. */
    width?: number;
    /** Indent JSON. Readable on a terminal, wasted bytes in a pipe. */
    pretty?: boolean;
    /** Strip null, empty string, empty array, and empty plain object fields before serializing. */
    omitEmpty?: boolean;
    /** Colour the table: dim headers, the first column as a key, status-like columns by tone. */
    theme?: Theme;
    /** The caller's own status words, when the shared vocabulary would misread them. */
    tones?: Readonly<Record<string, Tone>>;
  },
): string {
  let projected = value;
  if (options.fields?.length) {
    projected = options.fieldPaths ? selectFieldPaths(projected, options.fields) : selectLiteralFields(projected, options.fields);
  }
  if (options.excludeFields?.length) {
    projected = options.fieldPaths ? excludeFieldPaths(projected, options.excludeFields) : excludeLiteralFields(projected, options.excludeFields);
  }
  const filtered = options.omitEmpty ? stripEmptyValues(projected) : projected;
  if (options.format === "json") {
    return `${options.pretty === false ? JSON.stringify(filtered) : JSON.stringify(filtered, null, 2)}\n`;
  }
  if (options.format === "yaml") return stringifyYaml(filtered);
  return renderTable(filtered, options.columns, options.width, options.theme, options.tones);
}

/** Render structured output as tab-separated values with tabs and line breaks escaped. */
export function renderTsv(
  value: unknown,
  options: {
    fields?: readonly string[];
    fieldPaths?: boolean;
    excludeFields?: readonly string[];
    columns?: readonly [string, string][];
    omitEmpty?: boolean;
  } = {},
): string {
  let projected = value;
  if (options.fields?.length) {
    projected = options.fieldPaths ? selectFieldPaths(projected, options.fields) : selectLiteralFields(projected, options.fields);
  }
  if (options.excludeFields?.length) {
    projected = options.fieldPaths ? excludeFieldPaths(projected, options.excludeFields) : excludeLiteralFields(projected, options.excludeFields);
  }
  const filtered = options.omitEmpty ? stripEmptyValues(projected) : projected;
  return formatTsv(filtered, options.columns);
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

function defineSafe(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

interface FieldNode {
  leaf: boolean;
  children: Map<string, FieldNode>;
}

function buildFieldTree(paths: readonly string[]): FieldNode {
  const root: FieldNode = { leaf: false, children: new Map() };
  for (const raw of paths) {
    const parts = raw.split(".").filter(Boolean);
    let node = root;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] as string;
      let child = node.children.get(part);
      if (!child) {
        child = { leaf: false, children: new Map() };
        node.children.set(part, child);
      }
      if (i === parts.length - 1) child.leaf = true;
      node = child;
    }
  }
  return root;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasSelectableKey(obj: Record<string, unknown>, key: string): boolean {
  if (Object.hasOwn(obj, key)) return true;
  if (key === "__proto__") return false;
  let proto = Object.getPrototypeOf(obj);
  while (proto !== null && proto !== Object.prototype) {
    if (Object.hasOwn(proto, key)) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

function selectLiteralFields(value: unknown, fields: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => selectLiteralFields(item, fields));
  if (!isRecord(value)) return value;
  const picked: Record<string, unknown> = {};
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] as string;
    if (hasSelectableKey(value, field)) defineSafe(picked, field, value[field]);
  }
  return picked;
}

/** Unwrap custom object-returning `toJSON()` (excluding primitive-returning ones like `Date`) so `excludeFields` cannot leak hidden fields. */
function unwrapJsonRecord(value: Record<string, unknown>): { readonly target: Record<string, unknown>; readonly unwrapped: boolean } {
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    const serialized = (value as { toJSON: () => unknown }).toJSON();
    if (isRecord(serialized) && serialized !== value) return { target: serialized, unwrapped: true };
  }
  return { target: value, unwrapped: false };
}

function excludeLiteralFields(value: unknown, fields: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => excludeLiteralFields(item, fields));
  if (!isRecord(value)) return value;
  const { target, unwrapped } = unwrapJsonRecord(value);
  const keys = Object.keys(target);
  if (keys.length === 0) return unwrapped ? target : value;
  const omit = new Set(fields);
  const kept: Record<string, unknown> = {};
  let changed = false;
  for (const key of keys) {
    if (omit.has(key)) {
      changed = true;
      continue;
    }
    defineSafe(kept, key, target[key]);
  }
  return changed || unwrapped || isPlainObject(value) ? kept : value;
}

function includeByTree(value: unknown, tree: FieldNode): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const projected = includeByTree(value[i], tree);
      if (projected !== undefined) out.push(projected);
    }
    return value.length > 0 && out.length === 0 ? undefined : out;
  }
  if (!isRecord(value)) return undefined;
  const picked: Record<string, unknown> = {};
  for (const [key, child] of tree.children) {
    if (!hasSelectableKey(value, key)) continue;
    const raw = value[key];
    if (child.leaf || child.children.size === 0) {
      defineSafe(picked, key, raw);
      continue;
    }
    if (Array.isArray(raw)) {
      const nested = includeByTree(raw, child);
      if (nested !== undefined) defineSafe(picked, key, nested);
      continue;
    }
    if (isRecord(raw)) {
      const nested = includeByTree(raw, child);
      if (nested !== undefined && isPlainObject(nested) && Object.keys(nested).length > 0) {
        defineSafe(picked, key, nested);
      }
    }
  }
  return picked;
}

function excludeByTree(value: unknown, tree: FieldNode): unknown {
  if (Array.isArray(value)) return value.map((item) => excludeByTree(item, tree));
  if (!isRecord(value)) return value;
  const { target, unwrapped } = unwrapJsonRecord(value);
  const keys = Object.keys(target);
  if (keys.length === 0) return unwrapped ? target : value;
  const kept: Record<string, unknown> = {};
  let changed = false;
  for (const key of keys) {
    const child = tree.children.get(key);
    if (child?.leaf) {
      changed = true;
      continue;
    }
    const raw = target[key];
    const next = child && child.children.size > 0 ? excludeByTree(raw, child) : raw;
    if (next !== raw) changed = true;
    defineSafe(kept, key, next);
  }
  return changed || unwrapped || isPlainObject(value) ? kept : value;
}

function selectFieldPaths(value: unknown, fields: readonly string[]): unknown {
  const tree = buildFieldTree(fields);
  if (tree.children.size === 0) return Array.isArray(value) ? [] : {};
  const projected = includeByTree(value, tree);
  if (projected !== undefined) return projected;
  return Array.isArray(value) ? [] : {};
}

function excludeFieldPaths(value: unknown, fields: readonly string[]): unknown {
  const tree = buildFieldTree(fields);
  if (tree.children.size === 0) return value;
  return excludeByTree(value, tree);
}

/** Recursively omit null, undefined, empty string, empty array, and empty plain object fields. */
export function stripEmptyValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripEmptyValues(item));
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === null || item === undefined || item === "") continue;
    if (Array.isArray(item)) {
      if (item.length === 0) continue;
      defineSafe(out, key, item.map((entry) => stripEmptyValues(entry)));
      continue;
    }
    if (isPlainObject(item)) {
      const cleaned = stripEmptyValues(item);
      if (isPlainObject(cleaned) && Object.keys(cleaned).length === 0) continue;
      defineSafe(out, key, cleaned);
      continue;
    }
    defineSafe(out, key, item);
  }
  return out;
}

function escapeTsvCell(cell: string): string {
  return cell.replace(/[\t\r\n]+/gu, " ");
}

function formatTsv(value: unknown, columns?: readonly [string, string][]): string {
  const rows = Array.isArray(value) ? value : [value];
  if (rows.length === 0) return "";
  if (!rows.every(isRecord)) return `${rows.map((row) => escapeTsvCell(String(row))).join("\n")}\n`;
  const selected = columns ?? columnsOf(rows);
  const colCount = selected.length;
  const keys = selected.map(([key]) => key);
  const keyPaths = keys.map((key) => (key.includes(".") ? key.split(".") : null));
  const out = new Array<string>(rows.length + 1);
  out[0] = selected.map(([, label]) => escapeTsvCell(label)).join("\t");
  for (let r = 0; r < rows.length; r += 1) {
    if (!(r in rows)) {
      out[r + 1] = "";
      continue;
    }
    const row = rows[r] as Record<string, unknown>;
    const cells = new Array<string>(colCount);
    for (let c = 0; c < colCount; c += 1) {
      cells[c] = escapeTsvCell(formatCell(valueAt(row, keys[c] as string, keyPaths[c] ?? null)));
    }
    out[r + 1] = cells.join("\t");
  }
  return `${out.join("\n")}\n`;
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
