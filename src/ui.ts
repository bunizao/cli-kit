import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";

import type * as ClackTypes from "@clack/prompts";

import { isAgentEnvironment } from "./audience.js";
import { colorEnabled, painter } from "./color.js";
import { CliError } from "./errors.js";

type ClackModule = typeof ClackTypes;
let cachedClack: ClackModule | undefined;

async function loadClack(): Promise<ClackModule> {
  if (!cachedClack) {
    cachedClack = await import("@clack/prompts");
  }
  return cachedClack;
}

const SPINNER_FRAMES = ["◒", "◐", "◓", "◑"] as const;
const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/**
 * One choice offered to `select`. `hint` renders dimmed next to the label, so it is
 * the place for the secondary fact a person needs to tell two similar rows apart
 * (a unit code, a due date), never for an id.
 */
export interface Choice<T> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
}

/** What `select` resolves when the person presses Escape on a prompt opened with `back: true`. */
export const BACK: unique symbol = Symbol("cli-kit.back");

export interface SelectOptions<T> {
  /** Type-to-filter at any length; a short list still wants it when the person knows the name. */
  readonly search?: boolean;
  /** The row highlighted when the list opens. */
  readonly initial?: T;
  /**
   * Escape resolves `BACK` instead of cancelling, so a multi-step picker can return to the
   * previous step. Ctrl+C still cancels.
   */
  readonly back?: boolean;
}

export interface UiOptions {
  /** Keyboard input. Defaults to `process.stdin`. */
  readonly input?: NodeJS.ReadStream;
  /** Where prompts and progress draw. Defaults to `process.stderr` so `--json` stdout stays clean. */
  readonly output?: Writable;
  /** Force the interactive or plain path instead of detecting it from the streams and environment. */
  readonly interactive?: boolean;
  /** Environment consulted for agent markers. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Aborting it cancels whichever prompt is open. */
  readonly signal?: AbortSignal;
  /** The command `editor` runs instead of $VISUAL or $EDITOR; the file path is appended. */
  readonly editor?: string;
}

export interface Spinner {
  start(message: string): void;
  /** Replace the running text without ending the step. */
  message(message: string): void;
  /** End the step and leave `message` (or the last running text) as the permanent line. */
  stop(message?: string): void;
  error(message?: string): void;
  /** End the step and erase it, for progress whose outcome is printed elsewhere. */
  clear(): void;
}

export interface Ui {
  readonly interactive: boolean;
  /**
   * The CLI's wordmark, for the first screen a person sees (onboarding, a guided setup).
   * A pipe gets the tagline alone, so a transcript never carries the art.
   */
  banner(art: string, tagline?: string): void;
  intro(title: string): void;
  outro(message: string): void;
  step(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  note(message: string, title?: string): void;
  spinner(): Spinner;
  /**
   * Let the person pick one row. Above `AUTOCOMPLETE_FROM` choices the list becomes
   * type-to-filter, because arrowing through thirty forum threads is not a picker. The
   * filter matches every typed word anywhere in the label or hint, in any order.
   * Without a terminal this throws a usage error that lists the choices.
   */
  select<T>(message: string, choices: readonly Choice<T>[], options: SelectOptions<T> & { readonly back: true }): Promise<T | typeof BACK>;
  select<T>(message: string, choices: readonly Choice<T>[], options?: SelectOptions<T>): Promise<T>;
  /** Yes or no. Without a terminal this throws a usage error. */
  confirm(message: string, options?: { readonly initial?: boolean }): Promise<boolean>;
  /** One line of text. Without a terminal this returns `options.initial` or throws. */
  text(message: string, options?: { readonly placeholder?: string; readonly initial?: string; readonly validate?: (value: string) => string | undefined }): Promise<string>;
  /** One secret, echoed as dots. Without a terminal this throws; callers offer a stdin flag instead. */
  password(message: string): Promise<string>;
  /**
   * Several lines, written in the person's $VISUAL or $EDITOR the way git asks for a
   * commit message. Returns the file as saved. Without a terminal this throws; callers
   * offer a file or stdin flag instead.
   */
  editor(message: string, options?: { readonly initial?: string; readonly extension?: string }): Promise<string>;
}

export const AUTOCOMPLETE_FROM = 8;

/**
 * Every CLI in the family draws the same way: prompts, steps and spinners on stderr
 * in the clack style when a person is at the keyboard; plain completed lines when the
 * output is a pipe; and never a prompt without a terminal, because a hung agent is
 * worse than an error that says what to pass.
 */
export function createUi(options: UiOptions = {}): Ui {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stderr;
  const interactive = options.interactive
    ?? (Boolean(input.isTTY) && Boolean((output as Writable & { isTTY?: boolean }).isTTY) && !isAgentEnvironment(options.env));
  // Escape erases the abandoned step and the answer above it, so going back looks like
  // the earlier question was never answered. That needs to know how many rows each prompt
  // drew; clack redraws with relative moves, so counting newlines and cursor-up/down
  // sequences written through the ui gives it.
  let row = 0;
  const answered: Array<{ start: number; end: number }> = [];
  const drawn = interactive ? trackRows(output, delta => { row += delta; }) : output;
  const common = { input, output: drawn, ...(options.signal ? { signal: options.signal } : {}) };
  const plain = (text: string) => drawn.write(`${text}\n`);

  const paint = painter(colorEnabled(output as Writable & { isTTY?: boolean }, options.env));
  const bar = () => paint("gray", "│");
  const drawLog = (symbol: string, message: string) => {
    const lines = message.split("\n");
    const head = `${bar()}\n${symbol}  ${lines[0] ?? ""}\n`;
    const tail = lines.slice(1).map(line => `${bar()}  ${line}\n`).join("");
    drawn.write(head + tail);
  };
  const getColumns = () => {
    const cols = (output as Writable & { columns?: number }).columns;
    return typeof cols === "number" && Number.isFinite(cols) && cols > 0 ? cols : 80;
  };
  const charDisplayWidth = (ch: string): number => {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
    if (/^\p{Mn}|\p{Me}|\p{Cf}$/u.test(ch)) return 0;
    if (
      (cp >= 0x1100 && cp <= 0x115f)
      || cp === 0x2329 || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0x303e)
      || (cp >= 0x3040 && cp <= 0xa4cf)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe10 && cp <= 0xfe19)
      || (cp >= 0xfe30 && cp <= 0xfe6f)
      || (cp >= 0xff01 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
      || (cp >= 0x20000 && cp <= 0x3fffd)
    ) {
      return 2;
    }
    return 1;
  };
  const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const graphemeWidth = (grapheme: string): number => {
    if (!grapheme) return 0;
    const firstCp = grapheme.codePointAt(0) ?? 0;
    if (firstCp <= 0x1f || (firstCp >= 0x7f && firstCp <= 0x9f)) return 0;
    if (
      grapheme.includes("\u200d")
      || /\p{Emoji_Presentation}|[\u{1F1E6}-\u{1F1FF}]|\u20e3|\ufe0f/u.test(grapheme)
    ) return 2;
    if (/^(?:\p{Mn}|\p{Me}|\p{Cf})+$/u.test(grapheme)) return 0;
    return charDisplayWidth(String.fromCodePoint(firstCp));
  };
  const displayWidth = (text: string): number => {
    let w = 0;
    for (const { segment } of graphemeSegmenter.segment(stripAnsi(text))) w += graphemeWidth(segment);
    return w;
  };
  const wrappedRows = (line: string, cols: number): number => {
    const safeCols = Math.max(1, cols);
    let totalRows = 0;
    for (const seg of stripAnsi(line).split("\n")) {
      let rows = 1;
      let col = 0;
      for (const { segment } of graphemeSegmenter.segment(seg)) {
        const w = graphemeWidth(segment);
        if (w === 0) continue;
        if (col + w > safeCols && col > 0) {
          rows += 1;
          col = w;
        } else {
          col += w;
        }
      }
      totalRows += rows;
    }
    return Math.max(1, totalRows);
  };
  const tokenizeAnsi = (raw: string): Array<{ readonly ansi?: string; readonly char?: string; readonly width: number }> => {
    const tokens: Array<{ readonly ansi?: string; readonly char?: string; readonly width: number }> = [];
    const re = /\u001b\[[0-9;]*m/gu;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(raw)) !== null) {
      if (match.index > last) {
        for (const { segment } of graphemeSegmenter.segment(raw.slice(last, match.index))) {
          tokens.push({ char: segment, width: graphemeWidth(segment) });
        }
      }
      tokens.push({ ansi: match[0], width: 0 });
      last = match.index + match[0].length;
    }
    if (last < raw.length) {
      for (const { segment } of graphemeSegmenter.segment(raw.slice(last))) {
        tokens.push({ char: segment, width: graphemeWidth(segment) });
      }
    }
    return tokens;
  };
  const truncateToWidth = (text: string, maxWidth: number): string => {
    if (displayWidth(text) <= maxWidth) return text;
    if (maxWidth <= 1) return "…";
    let out = "";
    let w = 0;
    let openStyle = false;
    for (const tok of tokenizeAnsi(text)) {
      if (tok.ansi !== undefined) {
        out += tok.ansi;
        openStyle = tok.ansi !== "\u001b[0m" && tok.ansi !== "\u001b[m";
        continue;
      }
      if (w + tok.width > maxWidth - 1) break;
      out += tok.char!;
      w += tok.width;
    }
    return `${out}${openStyle ? "\u001b[0m" : ""}…`;
  };
  const wrapPlain = (text: string, maxWidth: number): string[] => {
    const out: string[] = [];
    for (const raw of text.split("\n")) {
      if (displayWidth(raw) <= maxWidth || maxWidth < 1) {
        out.push(raw);
        continue;
      }
      const tokens = tokenizeAnsi(raw);
      let activeStyles: string[] = [];
      const applyStyle = (seq: string) => {
        if (seq === "\u001b[0m" || seq === "\u001b[m") activeStyles = [];
        else activeStyles.push(seq);
      };
      let i = 0;
      while (i < tokens.length) {
        let lineOut = activeStyles.join("");
        let lineW = 0;
        let lastSpaceLineOut = "";
        let lastSpaceNextIdx = -1;
        let lastSpaceStyles: string[] = [];
        let hasVisible = false;
        while (i < tokens.length) {
          const tok = tokens[i]!;
          if (tok.ansi !== undefined) {
            lineOut += tok.ansi;
            applyStyle(tok.ansi);
            i += 1;
            continue;
          }
          if (lineW + tok.width > maxWidth && hasVisible) break;
          if (tok.char === " " && hasVisible) {
            lastSpaceLineOut = lineOut;
            lastSpaceNextIdx = i + 1;
            lastSpaceStyles = [...activeStyles];
          }
          lineOut += tok.char!;
          lineW += tok.width;
          hasVisible = true;
          i += 1;
        }
        if (i < tokens.length && lastSpaceNextIdx !== -1 && lastSpaceLineOut.length > 0) {
          lineOut = lastSpaceLineOut;
          i = lastSpaceNextIdx;
          activeStyles = lastSpaceStyles;
          while (i < tokens.length && tokens[i]!.char === " ") i += 1;
        } else {
          // Consume trailing style codes that belong to the end of this line before resetting.
          while (i < tokens.length && tokens[i]!.ansi !== undefined) {
            const seq = tokens[i]!.ansi!;
            lineOut += seq;
            applyStyle(seq);
            i += 1;
          }
          while (i < tokens.length && tokens[i]!.char === " ") i += 1;
        }
        if (activeStyles.length > 0 && i < tokens.length) lineOut += "\u001b[0m";
        out.push(lineOut);
      }
    }
    return out.length ? out : [""];
  };
  const drawNote = (message: string, title = "") => {
    const cols = getColumns();
    const maxContent = Math.max(1, cols - 6);
    const lines = wrapPlain(message, maxContent);
    const safeTitle = truncateToWidth(title, maxContent);
    const titleW = displayWidth(safeTitle);
    const width = Math.min(maxContent, Math.max(titleW, ...lines.map(displayWidth), 1));
    const titleBar = safeTitle
      ? `${safeTitle} ${paint("gray", `${"─".repeat(Math.max(1, width - titleW + 1))}╮`)}`
      : paint("gray", `${"─".repeat(width + 2)}╮`);
    const top = `${bar()}\n${paint("green", "◇")}  ${titleBar}\n`;
    const blank = `${bar()}  ${" ".repeat(width + 2)}${paint("gray", "│")}\n`;
    const body = lines.map(line => {
      const pad = Math.max(0, width - displayWidth(line));
      return `${bar()}  ${line}${" ".repeat(pad + 2)}${paint("gray", "│")}\n`;
    }).join("");
    const bottom = `${paint("gray", `├${"─".repeat(width + 4)}╯`)}\n`;
    drawn.write(top + blank + body + blank + bottom);
  };

  return {
    interactive,
    banner(art, tagline) {
      if (!interactive) {
        if (tagline) plain(tagline);
        return;
      }
      const lines = art.replace(/^\n+|\s+$/gu, "").split("\n").map(line => paint("cyan", line));
      drawn.write(`${lines.join("\n")}\n${tagline ? `${paint("dim", tagline)}\n` : ""}\n`);
    },
    intro: title => (interactive ? drawn.write(`${paint("gray", "┌")}  ${title}\n`) : plain(title)),
    outro: message => (interactive ? drawn.write(`${bar()}\n${paint("gray", "└")}  ${message}\n\n`) : plain(message)),
    step: message => (interactive ? drawLog(paint("green", "◇"), message) : plain(message)),
    info: message => (interactive ? drawLog(paint("blue", "●"), message) : plain(message)),
    warn: message => (interactive ? drawLog(paint("yellow", "▲"), message) : plain(`warning: ${message}`)),
    note: (message, title) => (interactive ? drawNote(message, title) : plain(title ? `${title}\n${message}` : message)),

    spinner() {
      if (interactive) {
        const isTty = Boolean((output as Writable & { isTTY?: boolean }).isTTY);
        let active = false;
        let cursorHidden = false;
        let current = "";
        let frame = 0;
        let extraRows = 0;
        let timer: ReturnType<typeof setInterval> | undefined;

        const clearCurrentFrame = () => {
          const moveUp = extraRows > 0 ? `\u001b[${extraRows}A` : "";
          extraRows = 0;
          return `${moveUp}\r\u001b[J`;
        };
        const renderFrame = () => {
          const prefix = clearCurrentFrame();
          const line = `${paint("magenta", SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!)}  ${current}`;
          const cols = getColumns();
          extraRows = Math.max(0, wrappedRows(line, cols) - 1);
          drawn.write(`${prefix}${line}`);
        };
        const stopTimer = () => {
          if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
          }
        };
        const onExit = () => {
          if (cursorHidden) {
            cursorHidden = false;
            output.write("\u001b[?25h");
          }
        };
        const cleanup = () => {
          process.off("SIGINT", onInterrupt);
          process.off("SIGTERM", onTerminate);
          process.off("exit", onExit);
          options.signal?.removeEventListener("abort", onAbort);
          stopTimer();
          if (cursorHidden) {
            cursorHidden = false;
            drawn.write("\u001b[?25h");
          }
        };
        const clearSpinner = () => {
          if (!active) return;
          active = false;
          const prefix = clearCurrentFrame();
          cleanup();
          drawn.write(`${prefix}\u001b[1A\r\u001b[J`);
        };
        const onAbort = () => {
          clearSpinner();
        };
        // Native spinner leaves stdin out of raw mode, so Ctrl+C delivers a real SIGINT:
        // the spinner erases itself, the CLI's own handler runs, and a CLI without one
        // still dies as Ctrl+C always has.
        const onInterrupt = () => {
          clearSpinner();
          if (!process.listenerCount("SIGINT")) process.kill(process.pid, "SIGINT");
        };
        const onTerminate = () => {
          clearSpinner();
          if (!process.listenerCount("SIGTERM")) process.kill(process.pid, "SIGTERM");
        };
        return {
          start: message => {
            if (active) clearSpinner();
            if (options.signal?.aborted) return;
            active = true;
            current = message;
            frame = 0;
            extraRows = 0;
            process.prependListener("SIGINT", onInterrupt);
            process.prependListener("SIGTERM", onTerminate);
            process.on("exit", onExit);
            options.signal?.addEventListener("abort", onAbort, { once: true });
            drawn.write(`${bar()}\n`);
            if (!active) return;
            if (isTty) {
              cursorHidden = true;
              drawn.write("\u001b[?25l");
            }
            if (!active) return;
            renderFrame();
            if (!active) return;
            timer = setInterval(() => {
              frame += 1;
              renderFrame();
            }, 80);
            timer.unref?.();
          },
          message: message => {
            current = message;
            if (active) renderFrame();
          },
          stop: message => {
            if (!active) return;
            active = false;
            const prefix = clearCurrentFrame();
            cleanup();
            drawn.write(`${prefix}${paint("green", "◇")}  ${message ?? current}\n`);
          },
          error: message => {
            if (!active) return;
            active = false;
            const prefix = clearCurrentFrame();
            cleanup();
            drawn.write(`${prefix}${paint("red", "■")}  ${message ?? current}\n`);
          },
          clear: () => clearSpinner(),
        };
      }
      // A pipe is read after the fact: only the outcome of a step is worth a line.
      let running = "";
      return {
        start: message => { running = message; },
        message: message => { running = message; },
        stop: message => plain(message ?? running),
        error: message => plain(`error: ${message ?? running}`),
        clear: () => { running = ""; },
      };
    },

    async select<T>(message: string, choices: readonly Choice<T>[], selectOptions: SelectOptions<T> = {}): Promise<T | typeof BACK> {
      if (!choices.length) throw new CliError("unexpected", `Nothing to choose for "${message}".`);
      if (!interactive) {
        throw new CliError("usage", `${message} needs a terminal to choose from ${choices.length} options.`, choices.map(c => c.label).join(", "));
      }
      const clack = await loadClack();
      // `Option<T>` is conditional on T being primitive, which an open generic cannot resolve.
      const list = choices.map(c => ({ value: c.value, label: c.label, ...(c.hint ? { hint: c.hint } : {}) })) as unknown as ClackTypes.Option<T>[];
      const initial = selectOptions.initial !== undefined ? { initialValue: selectOptions.initial } : {};
      // Clack reports Escape and Ctrl+C as the same cancel, so the key itself tells them apart.
      let escaped = false;
      const onKey = (_: unknown, key?: { name?: string }) => { escaped = key?.name === "escape"; };
      if (selectOptions.back) input.on("keypress", onKey);
      const start = row;
      let picked: T | symbol;
      try {
        picked = selectOptions.search || choices.length >= AUTOCOMPLETE_FROM
          ? await clack.autocomplete<T>({ message, options: list, placeholder: "Type to filter", maxItems: AUTOCOMPLETE_FROM, filter: matchesWords, ...initial, ...common })
          : await clack.select<T>({ message, options: list, ...initial, ...common });
      } finally {
        input.off("keypress", onKey);
      }
      if (selectOptions.back && escaped && clack.isCancel(picked)) {
        // The answer above is erased too only when nothing was drawn between it and this step.
        const previous = answered.at(-1)?.end === start ? answered.pop() : undefined;
        const up = row - (previous?.start ?? start);
        if (up > 0) drawn.write(`\u001b[${up}A\r\u001b[J`);
        return BACK;
      }
      const value = unwrap<T>(clack, picked);
      answered.push({ start, end: row });
      return value;
    },

    async confirm(message, confirmOptions = {}) {
      if (!interactive) throw new CliError("usage", `${message} needs a terminal to answer; pass --yes to confirm non-interactively.`);
      const clack = await loadClack();
      return unwrap<boolean>(clack, await clack.confirm({ message, initialValue: confirmOptions.initial ?? false, ...common }));
    },

    async text(message, textOptions = {}) {
      if (!interactive) {
        if (textOptions.initial !== undefined) return textOptions.initial;
        throw new CliError("usage", `${message} needs a terminal to answer.`);
      }
      const clack = await loadClack();
      const answer = await clack.text({
        message,
        ...(textOptions.placeholder !== undefined ? { placeholder: textOptions.placeholder } : {}),
        ...(textOptions.initial !== undefined ? { defaultValue: textOptions.initial, initialValue: textOptions.initial } : {}),
        ...(textOptions.validate ? { validate: (value: string | undefined) => textOptions.validate?.(value ?? "") } : {}),
        ...common,
      });
      return unwrap<string>(clack, answer);
    },

    async password(message) {
      if (!interactive) throw new CliError("usage", `${message} needs a terminal to enter a secret.`);
      const clack = await loadClack();
      return unwrap<string>(clack, await clack.password({ message, ...common }));
    },

    async editor(message, editorOptions = {}) {
      if (!interactive) throw new CliError("usage", `${message} needs a terminal to open an editor.`);
      const env = options.env ?? process.env;
      const command = options.editor ?? env.VISUAL ?? env.EDITOR ?? (process.platform === "win32" ? "notepad" : "vi");
      const dir = mkdtempSync(join(tmpdir(), "cli-kit-"));
      const file = join(dir, `message${editorOptions.extension ?? ".md"}`);
      try {
        writeFileSync(file, editorOptions.initial ?? "", "utf8");
        drawLog(paint("green", "◇"), `${message}: opening ${command}, save and close to continue.`);
        // The editor owns the terminal until it exits; a shell lets "code --wait" style values work.
        const result = spawnSync(`${command} "${file}"`, { stdio: "inherit", shell: true });
        if (result.status !== 0) throw new CliError("cancelled", `${command} exited with status ${result.status ?? "unknown"}.`);
        return readFileSync(file, "utf8");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

let lastSearchRaw = "";
let lastSearchMatchers: ReadonlyArray<string | RegExp> = [];

function compileSearch(search: string): ReadonlyArray<string | RegExp> {
  if (search === lastSearchRaw) return lastSearchMatchers;
  lastSearchRaw = search;
  const words = search.toLowerCase().split(/\s+/u);
  const compiled: Array<string | RegExp> = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word) continue;
    compiled.push(/^\d+$/u.test(word) ? new RegExp(`(?<!\\d)${word}`, "u") : word);
  }
  lastSearchMatchers = compiled;
  return compiled;
}

// "2086 week 5" should find "FIT2086 · Week 5": each typed word on its own, anywhere in
// the label or hint. A number starts a run of digits, so "5" finds "Week 5" and "2086"
// finds "FIT2086", but "5" does not find "Week 15".
function matchesWords(search: string, option: { label?: string; hint?: string }): boolean {
  const matchers = compileSearch(search);
  if (matchers.length === 0) return true;
  const text = `${option.label ?? ""} ${option.hint ?? ""}`.toLowerCase();
  for (let i = 0; i < matchers.length; i += 1) {
    const matcher = matchers[i]!;
    if (typeof matcher === "string" ? !text.includes(matcher) : !matcher.test(text)) return false;
  }
  return true;
}

// Everything else about the stream (columns, isTTY, resize events) is the real one.
function trackRows(output: Writable, moved: (rows: number) => void): Writable {
  const write = (chunk: unknown, ...rest: unknown[]) => {
    for (const match of String(chunk).matchAll(/\u001b\[(\d*)([AB])|\n/gu)) {
      moved(match[0] === "\n" ? 1 : (match[2] === "A" ? -1 : 1) * Number(match[1] || 1));
    }
    return (output.write as (...args: unknown[]) => boolean)(chunk, ...rest);
  };
  return new Proxy(output, {
    get(target, property) {
      if (property === "write") return write;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Ctrl+C or Escape inside a prompt is the person's decision, reported with exit 130 like a signal. */
function unwrap<T>(clack: ClackModule, value: T | symbol): T {
  if (clack.isCancel(value)) throw new CliError("cancelled", "Cancelled.");
  return value as T;
}
