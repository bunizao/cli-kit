/**
 * Sliding-window concurrency pool: unlike chunked `Promise.all(slice)` barriers, a fast
 * item immediately starts the next unit of work instead of waiting for the slowest peer.
 */
export async function mapLimit(items, concurrency, fn) {
    const count = items.length;
    if (count === 0)
        return [];
    const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, count));
    const results = new Array(count);
    let next = 0;
    async function worker() {
        while (true) {
            const index = next++;
            if (index >= count)
                return;
            results[index] = await fn(items[index], index);
        }
    }
    await Promise.all(Array.from({ length: limit }, worker));
    return results;
}
/**
 * Fast zero-dependency parser for flat `key: value` YAML config files (avoiding loading
 * the full `yaml` library on startup for trivial 1-5 line configs). Returns `undefined`
 * whenever the text uses nested blocks, lists, anchors, multiline scalars, or escapes so
 * callers can fall back to the full `yaml` parser.
 */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_YAML_KEYS = new Set([
    "true", "false", "null", "yes", "no", "on", "off", "y", "n", "~", ".nan", ".inf", "+.inf", "-.inf",
]);
const UNSAFE_PLAIN_START = /^[\[\]{}|>&*!%@`?,:#]/u;
const NON_ASCII_SPACE = /[\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u;
export function parseSimpleYaml(text) {
    if (NON_ASCII_SPACE.test(text))
        return undefined;
    const result = {};
    let hasEntry = false;
    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#"))
            continue;
        // Indentation, list items, directives, document markers, or flow collections -> full parser
        if (rawLine !== rawLine.trimStart())
            return undefined;
        if (trimmed.startsWith("-") || trimmed.startsWith("%") || trimmed === "---" || trimmed === "...")
            return undefined;
        const colon = trimmed.indexOf(":");
        if (colon <= 0)
            return undefined;
        // YAML 1.2 requires whitespace after ":" for a block mapping entry (rules out bare URLs like "https://...").
        const afterColon = trimmed[colon + 1];
        if (afterColon !== " " && afterColon !== "\t")
            return undefined;
        const key = trimmed.slice(0, colon).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)
            || UNSAFE_KEYS.has(key)
            || RESERVED_YAML_KEYS.has(key.toLowerCase())
            || Object.hasOwn(result, key))
            return undefined;
        const rest = trimmed.slice(colon + 1).trim();
        if (!rest)
            return undefined;
        if (UNSAFE_PLAIN_START.test(rest))
            return undefined;
        if (rest.startsWith('"') || rest.startsWith("'")) {
            if (rest.length < 2 || !rest.endsWith(rest[0]))
                return undefined;
            const inner = rest.slice(1, -1);
            if (rest[0] === '"' && (inner.includes("\\") || inner.includes('"')))
                return undefined;
            if (rest[0] === "'" && inner.includes("'"))
                return undefined;
            result[key] = inner;
            hasEntry = true;
            continue;
        }
        if (/[ \t]#/.test(rest) || /:(?:[ \t]|$)/.test(rest))
            return undefined;
        if (rest === "true")
            result[key] = true;
        else if (rest === "false")
            result[key] = false;
        else if (rest === "null" || rest === "~")
            result[key] = null;
        else if (/^(?:true|false|null)$/i.test(rest))
            return undefined;
        else if (/^[+-]?\.(?:inf|nan)$/i.test(rest))
            return undefined;
        else if (/^0[xo][0-9a-f_]+$/i.test(rest))
            return undefined;
        else if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)[eE][+-]?\d+$/.test(rest))
            return undefined;
        else if (/^(?:\+|-?0\d|-?\.\d|-?\d+\.$)/.test(rest))
            return undefined;
        else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rest))
            result[key] = Number(rest);
        else if (rest.startsWith("-"))
            return undefined;
        else
            result[key] = rest;
        hasEntry = true;
    }
    return hasEntry ? result : undefined;
}
