import type { Theme, Tone } from "./theme.js";
export type OutputFormat = "table" | "json" | "yaml";
export interface FormatOptions {
    readonly json?: boolean;
    readonly yaml?: boolean;
    readonly table?: boolean;
    readonly fields?: string;
}
export declare function resolveFormat(options: FormatOptions, isTty: boolean): OutputFormat;
/** The format a command will use, read from raw argv before Commander has parsed anything. */
export declare function formatFromArgv(argv: readonly string[], isTty: boolean): OutputFormat;
export declare function render(value: unknown, options: {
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
}): string;
/** Render structured output as tab-separated values with tabs and line breaks escaped. */
export declare function renderTsv(value: unknown, options?: {
    fields?: readonly string[];
    fieldPaths?: boolean;
    excludeFields?: readonly string[];
    columns?: readonly [string, string][];
    omitEmpty?: boolean;
}): string;
export declare function writeOutput(text: string, options: {
    output?: string;
}): Promise<void>;
/** Recursively omit null, undefined, empty string, empty array, and empty plain object fields. */
export declare function stripEmptyValues(value: unknown): unknown;
