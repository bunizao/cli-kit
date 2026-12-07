// Turns a downloaded file into MCP tool-result content that a hosted client passes to
// the model. Hosted clients show images but silently drop every other binary resource,
// so documents become Markdown through Workers AI's toMarkdown, which runs outside the
// Worker and costs it almost no CPU. Runtime-neutral: the converter is passed in.
// The image types Claude, ChatGPT and Gemini accept, at the Claude API's per-image cap.
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// toMarkdown's documented document formats. Images are left out on purpose: converting
// one runs two AI models and spends neurons, while an image block costs nothing.
const DOCUMENT_TYPES = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xlsm: "application/vnd.ms-excel.sheet.macroenabled.12",
    xlsb: "application/vnd.ms-excel.sheet.binary.macroenabled.12",
    xls: "application/vnd.ms-excel",
    et: "application/vnd.ms-excel",
    ods: "application/vnd.oasis.opendocument.spreadsheet",
    odt: "application/vnd.oasis.opendocument.text",
    csv: "text/csv",
    numbers: "application/vnd.apple.numbers",
    html: "text/html",
    htm: "text/html",
    xml: "application/xml",
};
const DOCUMENT_MIME_TYPES = new Set(Object.values(DOCUMENT_TYPES));
const EXTENSION_TYPES = {
    ...DOCUMENT_TYPES, png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};
const TEXT_EXTENSIONS = new Set([
    "txt", "md", "markdown", "csv", "tsv", "json", "yaml", "yml", "toml", "ini", "log", "tex",
    "py", "ipynb", "js", "mjs", "ts", "tsx", "jsx", "java", "kt", "c", "h", "cc", "cpp", "hpp",
    "cs", "go", "rs", "rb", "php", "swift", "scala", "hs", "ml", "r", "m", "sql", "sh", "css",
]);
const GENERIC_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream", "application/x-download", "application/force-download"]);
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;
const NOISE_HTML_TAGS = new Set(["script", "style", "svg", "noscript"]);
const RAW_TEXT_NOISE_TAGS = new Set(["script", "style"]);
const VERBATIM_RAW_HTML_TAGS = new Set(["textarea", "title"]);
/** ASCII-only lowercasing preserving 1:1 UTF-16 code unit indices (unlike String#toLowerCase on U+0130 `İ`). */
function toAsciiLower(text) {
    let out = "";
    let chunkStart = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code >= 65 && code <= 90) {
            if (i > chunkStart)
                out += text.slice(chunkStart, i);
            out += String.fromCharCode(code + 32);
            chunkStart = i + 1;
        }
    }
    if (chunkStart === 0)
        return text;
    if (chunkStart < text.length)
        out += text.slice(chunkStart);
    return out;
}
function matchFenceClose(line, fence) {
    let i = 0;
    while (i < 3 && i < line.length && line.charCodeAt(i) === 32)
        i += 1;
    if (i >= line.length || line[i] !== fence.char)
        return false;
    let run = 0;
    while (i + run < line.length && line[i + run] === fence.char)
        run += 1;
    if (run < fence.length)
        return false;
    for (let k = i + run; k < line.length; k += 1) {
        const code = line.charCodeAt(k);
        if (code !== 32 && code !== 9)
            return false;
    }
    return true;
}
function isBase64Char(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 43 || code === 47 || code === 61;
}
function isMimeChar(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 46 || code === 43 || code === 45;
}
/** Single-pass O(n) replacement for inline Markdown data:image URIs and bare base64 data:image URIs. */
function stripInlineDataImagesLinear(text) {
    const lower = toAsciiLower(text);
    if (!lower.includes("data:image/"))
        return text;
    let out = "";
    let pos = 0;
    let noParen = false;
    const len = text.length;
    while (pos < len) {
        const idx = lower.indexOf("data:image/", pos);
        if (idx === -1) {
            out += text.slice(pos);
            break;
        }
        // Check if preceded by `![alt](` (optional whitespace after `(`) scanning back at most to `pos` (strictly O(n)).
        let mdStart = -1;
        let mdAlt = "";
        let parenIdx = idx - 1;
        while (parenIdx >= pos && (text[parenIdx] === " " || text[parenIdx] === "\t"))
            parenIdx -= 1;
        if (parenIdx >= pos && text[parenIdx] === "(" && parenIdx - 1 >= pos && text[parenIdx - 1] === "]") {
            for (let k = parenIdx - 2; k >= pos; k -= 1) {
                const ch = text[k];
                if (ch === "]" || ch === "\n" || ch === "\r")
                    break;
                if (ch === "[" && k - 1 >= pos && text[k - 1] === "!") {
                    mdStart = k - 1;
                    mdAlt = text.slice(k + 1, parenIdx - 1).trim();
                    break;
                }
            }
        }
        if (mdStart !== -1 && !noParen) {
            const closeParen = text.indexOf(")", idx);
            if (closeParen !== -1) {
                out += text.slice(pos, mdStart);
                out += mdAlt ? `[image: ${mdAlt}]` : "[inline image omitted]";
                pos = closeParen + 1;
                continue;
            }
            noParen = true;
        }
        // Bare `data:image/<subtype>;base64,<64+ base64 chars>`
        let scan = idx + 11;
        while (scan < len && isMimeChar(text.charCodeAt(scan)))
            scan += 1;
        if (lower.startsWith(";base64,", scan)) {
            const b64Start = scan + 8;
            let b64End = b64Start;
            while (b64End < len && isBase64Char(text.charCodeAt(b64End)))
                b64End += 1;
            if (b64End - b64Start >= 64) {
                out += text.slice(pos, idx);
                out += "[inline image omitted]";
                pos = b64End;
                continue;
            }
        }
        out += text.slice(pos, idx + 11);
        pos = idx + 11;
    }
    return out;
}
/**
 * Strictly O(n) paragraph-level HTML comment stripper that ignores comments inside
 * single-line or multiline inline backtick code spans within the same paragraph.
 */
function stripHtmlCommentsOutsideCode(paragraph) {
    if (!paragraph.includes("<!--"))
        return { text: paragraph, openedComment: false };
    const len = paragraph.length;
    // Pre-index all backtick runs by length once so matching closing runs is amortized O(1) (strictly O(n) worst-case).
    let runsByLen;
    let cursorByLen;
    if (paragraph.includes("`")) {
        runsByLen = new Map();
        cursorByLen = new Map();
        for (let k = 0; k < len;) {
            if (paragraph[k] === "`") {
                let run = 0;
                while (k + run < len && paragraph[k + run] === "`")
                    run += 1;
                let list = runsByLen.get(run);
                if (!list) {
                    list = [];
                    runsByLen.set(run, list);
                }
                list.push(k);
                k += run;
            }
            else {
                k += 1;
            }
        }
    }
    let out = "";
    let i = 0;
    while (i < len) {
        if (paragraph[i] === "`" && runsByLen && cursorByLen) {
            let ticks = 0;
            while (i + ticks < len && paragraph[i + ticks] === "`")
                ticks += 1;
            const list = runsByLen.get(ticks);
            if (list) {
                let idx = cursorByLen.get(ticks) ?? 0;
                while (idx < list.length && list[idx] <= i)
                    idx += 1;
                cursorByLen.set(ticks, idx);
                if (idx < list.length) {
                    const close = list[idx];
                    cursorByLen.set(ticks, idx + 1);
                    out += paragraph.slice(i, close + ticks);
                    i = close + ticks;
                    continue;
                }
            }
            out += paragraph.slice(i, i + ticks);
            i += ticks;
            continue;
        }
        if (paragraph.startsWith("<!--", i)) {
            const close = paragraph.indexOf("-->", i + 4);
            if (close !== -1) {
                i = close + 3;
                continue;
            }
            return { text: out, openedComment: true };
        }
        out += paragraph[i];
        i += 1;
    }
    return { text: out, openedComment: false };
}
function trimTrailingKeepingHardBreak(line) {
    let end = line.length;
    while (end > 0) {
        const code = line.charCodeAt(end - 1);
        if (code !== 32 && code !== 9)
            break;
        end -= 1;
    }
    if (end === 0)
        return "";
    if (end === line.length)
        return line;
    const trimmed = line.slice(0, end);
    // Preserve CommonMark hard line break (two or more trailing ASCII spaces before optional spaces/tabs).
    return line.length - end >= 2 && line.charCodeAt(end) === 32 && line.charCodeAt(end + 1) === 32 ? `${trimmed}  ` : trimmed;
}
function trimTrailingNewlines(text) {
    let end = text.length;
    while (end > 0) {
        const code = text.charCodeAt(end - 1);
        if (code !== 10 && code !== 13)
            break;
        end -= 1;
    }
    return end === text.length ? text : text.slice(0, end);
}
function fenceFor(code) {
    let maxRun = 2;
    for (const match of code.matchAll(/`+/gu)) {
        if (match[0].length > maxRun)
            maxRun = match[0].length;
    }
    return "`".repeat(maxRun + 1);
}
function splitLinesPreservingEol(text) {
    const result = [];
    let start = 0;
    const len = text.length;
    for (let i = 0; i < len; i += 1) {
        const ch = text[i];
        if (ch === "\r") {
            const eol = text[i + 1] === "\n" ? "\r\n" : "\r";
            result.push({ body: text.slice(start, i), eol });
            if (eol.length === 2)
                i += 1;
            start = i + 1;
        }
        else if (ch === "\n") {
            result.push({ body: text.slice(start, i), eol: "\n" });
            start = i + 1;
        }
    }
    if (start < len || result.length === 0) {
        result.push({ body: text.slice(start), eol: "" });
    }
    return result;
}
const LIST_ITEM_MARKER = /^( {0,3})((?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/u;
const BLOCKQUOTE_MARKER = /^( {0,3})>([ \t]?)/u;
function peelBlockquoteMarker(text) {
    const m = BLOCKQUOTE_MARKER.exec(text);
    if (!m)
        return undefined;
    const lead = m[1].length;
    const sep = m[2];
    const tail = text.slice(m[0].length);
    if (sep === "\t") {
        const colAfterGt = lead + 1;
        const tabWidth = 4 - (colAfterGt % 4);
        const leftover = tabWidth - 1;
        return leftover > 0 ? `${" ".repeat(leftover)}${tail}` : tail;
    }
    return tail;
}
/** Consume `required` visual columns of leading spaces/tabs (CommonMark 4-col tab stops); returns remaining text or undefined. */
function consumeIndentColumns(text, required) {
    let col = 0;
    let i = 0;
    while (i < text.length && col < required) {
        const code = text.charCodeAt(i);
        if (code === 32) {
            col += 1;
            i += 1;
        }
        else if (code === 9) {
            const tabAdvance = 4 - (col % 4);
            col += tabAdvance;
            i += 1;
            if (col > required) {
                // Partially consumed tab expands the leftover columns into spaces per CommonMark.
                return `${" ".repeat(col - required)}${text.slice(i)}`;
            }
        }
        else {
            break;
        }
    }
    return col >= required ? text.slice(i) : undefined;
}
/** Peel active container layers (blockquotes and list item indents in any nesting order) from a line. */
function peelContainers(body, layers) {
    let rest = body;
    let matched = 0;
    for (let i = 0; i < layers.length; i += 1) {
        const layer = layers[i];
        if (layer.kind === "quote") {
            const next = peelBlockquoteMarker(rest);
            if (next === undefined)
                break;
            rest = next;
            matched += 1;
        }
        else {
            if (rest.trim().length === 0) {
                // Blank line stays inside open list containers.
                return { matched: layers.length, rest: "", blankAfterPrefix: true };
            }
            const next = consumeIndentColumns(rest, layer.indent);
            if (next === undefined)
                break;
            rest = next;
            matched += 1;
        }
    }
    return { matched, rest, blankAfterPrefix: rest.trim().length === 0 };
}
/** Peel active + newly opened blockquote/list containers from a non-blank line and test for a fence opener. */
function advanceContainersAndMatchFence(line, activeContainers) {
    const peeled = peelContainers(line, activeContainers);
    activeContainers.length = peeled.matched;
    let candidate = peeled.rest;
    while (candidate.length > 0) {
        const qNext = peelBlockquoteMarker(candidate);
        if (qNext !== undefined) {
            activeContainers.push({ kind: "quote" });
            candidate = qNext;
            continue;
        }
        const lm = LIST_ITEM_MARKER.exec(candidate);
        if (lm) {
            const leadSpaces = lm[1].length;
            const markerPart = lm[2];
            let markerCols = leadSpaces;
            for (let k = 0; k < markerPart.length; k += 1) {
                markerCols += markerPart.charCodeAt(k) === 9 ? 4 - (markerCols % 4) : 1;
            }
            activeContainers.push({ kind: "list", indent: markerCols });
            candidate = lm[3];
            continue;
        }
        break;
    }
    const fenceMatch = FENCE_OPEN.exec(candidate);
    if (!fenceMatch)
        return undefined;
    const marker = fenceMatch[1];
    const info = candidate.slice(fenceMatch[0].length);
    if (marker[0] === "`" && info.includes("`"))
        return undefined;
    return { char: marker[0], length: marker.length, containers: [...activeContainers] };
}
/**
 * Normalize Markdown to remove zero-information token bloat (inline base64 images,
 * HTML comments outside code, zero-width spaces, excess blank lines) in strictly O(n) time
 * while preserving fenced code blocks (CRLF, blank lines, trailing spaces, blockquote/list
 * containers) verbatim, multiline inline code spans, Markdown hard breaks, and ZWJ joiners.
 */
export function cleanMarkdown(raw) {
    const lines = splitLinesPreservingEol(raw);
    let activeFence;
    let inHtmlComment = false;
    const activeContainers = [];
    const out = [];
    let consecutiveBlankProse = 0;
    let proseBuf = [];
    const emitBlankProse = () => {
        consecutiveBlankProse += 1;
        if (out.length === 0 || consecutiveBlankProse > 1)
            return;
        out.push({ text: "\n", isFence: false });
    };
    const flushProse = () => {
        if (proseBuf.length === 0)
            return;
        const batch = proseBuf;
        proseBuf = [];
        const normalizedBodies = batch.map((item) => stripInlineDataImagesLinear(item.body)
            .replace(/[\u200b\ufeff\u00ad]/gu, "")
            .replace(/\u00a0/gu, " "));
        const joined = normalizedBodies.join("\n");
        const stripped = stripHtmlCommentsOutsideCode(joined);
        if (stripped.openedComment)
            inHtmlComment = true;
        const processedLines = stripped.text.split("\n");
        for (let k = 0; k < processedLines.length; k += 1) {
            const cleaned = trimTrailingKeepingHardBreak(processedLines[k]);
            if (cleaned.length === 0) {
                emitBlankProse();
            }
            else {
                consecutiveBlankProse = 0;
                const srcEol = batch[Math.min(k, batch.length - 1)].eol;
                const hasLineBreak = k < processedLines.length - 1 || srcEol.length > 0;
                out.push({ text: hasLineBreak ? `${cleaned}\n` : cleaned, isFence: false });
            }
        }
    };
    for (let index = 0; index < lines.length; index += 1) {
        const entry = lines[index];
        if (activeFence) {
            const peeled = peelContainers(entry.body, activeFence.containers);
            if (peeled.matched === activeFence.containers.length) {
                if (!peeled.blankAfterPrefix && matchFenceClose(peeled.rest, activeFence)) {
                    activeFence = undefined;
                }
                out.push({ text: `${entry.body}${entry.eol}`, isFence: true });
                consecutiveBlankProse = 0;
                continue;
            }
            // Container (blockquote or list item) ended before fence close.
            activeFence = undefined;
        }
        let line = entry.body;
        if (inHtmlComment) {
            const close = line.indexOf("-->");
            if (close === -1)
                continue;
            line = line.slice(close + 3);
            inHtmlComment = false;
        }
        if (line.trim().length === 0) {
            flushProse();
            emitBlankProse();
            continue;
        }
        if (line === entry.body) {
            // Snapshot activeContainers before testing whether this line starts a fenced block;
            // if it does, flush preceding prose FIRST so an already-open multiline HTML comment
            // (`<!--\n```\nhidden\n```\n-->`) takes precedence over fence detection!
            const savedContainers = [...activeContainers];
            const openedFence = advanceContainersAndMatchFence(line, activeContainers);
            if (openedFence) {
                flushProse();
                if (inHtmlComment) {
                    activeContainers.length = 0;
                    activeContainers.push(...savedContainers);
                    const close = line.indexOf("-->");
                    if (close === -1)
                        continue;
                    line = line.slice(close + 3);
                    inHtmlComment = false;
                    if (line.trim().length === 0) {
                        emitBlankProse();
                        continue;
                    }
                    proseBuf.push({ body: line, eol: entry.eol });
                    continue;
                }
                activeFence = openedFence;
                out.push({ text: `${entry.body}${entry.eol}`, isFence: true });
                consecutiveBlankProse = 0;
                continue;
            }
        }
        proseBuf.push({ body: line, eol: entry.eol });
    }
    flushProse();
    // Trim trailing blank prose lines and trailing prose line break only (never modify fenced code or its EOL).
    if (!activeFence) {
        while (out.length > 0 && !out[out.length - 1].isFence && out[out.length - 1].text.trim().length === 0) {
            out.pop();
        }
        if (out.length > 0 && !out[out.length - 1].isFence) {
            const last = out[out.length - 1];
            const strippedEol = trimTrailingNewlines(last.text);
            if (strippedEol !== last.text) {
                out[out.length - 1] = { text: strippedEol, isFence: false };
            }
        }
    }
    return out.map((item) => item.text).join("");
}
function extractOutline(text) {
    const lines = text.split(/\r\n|\r|\n/u);
    const headings = [];
    let activeFence;
    let inHtmlComment = false;
    const activeContainers = [];
    for (let i = 0; i < lines.length; i += 1) {
        let line = lines[i];
        if (activeFence) {
            const peeled = peelContainers(line, activeFence.containers);
            if (peeled.matched === activeFence.containers.length) {
                if (!peeled.blankAfterPrefix && matchFenceClose(peeled.rest, activeFence))
                    activeFence = undefined;
                continue;
            }
            activeFence = undefined;
        }
        if (inHtmlComment) {
            const close = line.indexOf("-->");
            if (close === -1)
                continue;
            line = line.slice(close + 3);
            inHtmlComment = false;
        }
        if (line.trim().length === 0)
            continue;
        const stripped = stripHtmlCommentsOutsideCode(line);
        if (stripped.openedComment)
            inHtmlComment = true;
        line = stripped.text;
        if (line.trim().length === 0)
            continue;
        const openedFence = advanceContainersAndMatchFence(line, activeContainers);
        if (openedFence) {
            activeFence = openedFence;
            continue;
        }
        if (/^#{1,6}\s+\S/u.test(line)) {
            headings.push(`L${i + 1}: ${line.trim()}`);
        }
    }
    if (headings.length === 0)
        return undefined;
    return `${headings.join("\n")}\n\n[${lines.length} lines, ${text.length} chars]`;
}
function paginateText(text, options) {
    const source = options.outline ? (extractOutline(text) ?? text) : text;
    const rawOffset = options.offset ?? 0;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    const flooredMax = options.maxChars !== undefined && Number.isFinite(options.maxChars) ? Math.floor(options.maxChars) : undefined;
    const maxChars = flooredMax !== undefined && flooredMax >= 1 ? flooredMax : undefined;
    if (offset === 0 && (maxChars === undefined || source.length <= maxChars))
        return source;
    if (offset >= source.length) {
        return `[End of document: total ${source.length} chars; requested offset=${offset}]`;
    }
    let end = maxChars === undefined ? source.length : Math.min(source.length, offset + maxChars);
    if (end < source.length) {
        const breakAt = source.lastIndexOf("\n", end);
        if (breakAt > offset + Math.floor((end - offset) * 0.7))
            end = breakAt;
        const code = source.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
            if (end === offset + 1 && end + 1 <= source.length)
                end += 1;
            else if (end > offset + 1)
                end -= 1;
        }
    }
    const slice = source.slice(offset, end);
    if (end >= source.length)
        return slice;
    return `${slice}\n\n[Truncated: showing chars ${offset}..${end} of ${source.length}; pass offset=${end} to continue]`;
}
function isTagNameChar(code) {
    return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}
function isHtmlSpace(code) {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}
/**
 * Scan to the closing `>` of an HTML opening tag in one forward pass, respecting quoted
 * attributes and HTML5 unquoted attribute values (including whitespace after `=`, e.g. `data-x= x/>`).
 */
function scanOpeningTagEnd(input, start) {
    const len = input.length;
    let openEnd = start;
    let quote = 0;
    let attrState = "space";
    let selfClosingSlash = false;
    while (openEnd < len) {
        const code = input.charCodeAt(openEnd);
        if (quote !== 0) {
            if (code === quote) {
                quote = 0;
                attrState = "space";
            }
        }
        else if (code === 62 /* > */) {
            break;
        }
        else if (code === 34 /* " */ || code === 39 /* ' */) {
            quote = code;
            selfClosingSlash = false;
        }
        else if (isHtmlSpace(code)) {
            if (attrState === "name")
                attrState = "afterName";
            else if (attrState !== "afterEq" && attrState !== "afterName")
                attrState = "space";
            selfClosingSlash = false;
        }
        else if (code === 61 /* = */ && (attrState === "name" || attrState === "afterName")) {
            attrState = "afterEq";
            selfClosingSlash = false;
        }
        else if (code === 47 /* / */ && attrState !== "unquoted" && attrState !== "afterEq") {
            selfClosingSlash = true;
            attrState = "space";
        }
        else {
            selfClosingSlash = false;
            if (attrState === "afterEq")
                attrState = "unquoted";
            else if (attrState === "space" || attrState === "afterName")
                attrState = "name";
        }
        openEnd += 1;
    }
    return { openEnd, selfClosingSlash };
}
/**
 * Strictly O(n) single-pass HTML noise stripper: removes comments and
 * `<script>`/`<style>`/`<svg>`/`<noscript>` elements while respecting quoted attributes
 * and comments inside markup so every character is visited at most once.
 */
function stripHtmlNoise(html) {
    const input = html;
    const lower = toAsciiLower(input);
    const len = input.length;
    const segments = [];
    let out = "";
    let pos = 0;
    const flushNormal = () => {
        if (out.length > 0) {
            segments.push({ text: out, verbatim: false });
            out = "";
        }
    };
    while (pos < len) {
        const lt = input.indexOf("<", pos);
        if (lt === -1) {
            out += input.slice(pos);
            break;
        }
        out += input.slice(pos, lt);
        // HTML comment: skip cleanly (tags inside comments never eat following content).
        if (input.startsWith("<!--", lt)) {
            const endComment = input.indexOf("-->", lt + 4);
            if (endComment === -1)
                break;
            pos = endComment + 3;
            continue;
        }
        // Parse opening tag name.
        let nameEnd = lt + 1;
        if (nameEnd < len && ((lower.charCodeAt(nameEnd) >= 97 && lower.charCodeAt(nameEnd) <= 122))) {
            while (nameEnd < len && isTagNameChar(input.charCodeAt(nameEnd)))
                nameEnd += 1;
            const tagName = lower.slice(lt + 1, nameEnd);
            const afterCode = nameEnd < len ? input.charCodeAt(nameEnd) : -1;
            const validBoundary = afterCode === 62 /* > */ || afterCode === 47 /* / */ || isHtmlSpace(afterCode);
            if (validBoundary) {
                const { openEnd, selfClosingSlash } = scanOpeningTagEnd(input, nameEnd);
                if (openEnd >= len) {
                    // Unclosed opening tag: preserve verbatim and stop cleanly (O(n)).
                    out += input.slice(lt);
                    break;
                }
                if (!NOISE_HTML_TAGS.has(tagName)) {
                    // HTML5 RCDATA elements (`<textarea>`, `<title>`) never self-close (e.g. `<textarea name=notes/>`):
                    // preserve body byte-verbatim up to matching close tag.
                    if (VERBATIM_RAW_HTML_TAGS.has(tagName)) {
                        let scan = openEnd + 1;
                        while (scan < len) {
                            const nextLt = input.indexOf("<", scan);
                            if (nextLt === -1) {
                                scan = len;
                                break;
                            }
                            if (input.charCodeAt(nextLt + 1) === 47 /* / */ && lower.startsWith(tagName, nextLt + 2)) {
                                let closeEnd = nextLt + 2 + tagName.length;
                                while (closeEnd < len && isHtmlSpace(input.charCodeAt(closeEnd)))
                                    closeEnd += 1;
                                if (closeEnd < len && input.charCodeAt(closeEnd) === 62 /* > */) {
                                    scan = closeEnd + 1;
                                    break;
                                }
                            }
                            scan = nextLt + 1;
                        }
                        flushNormal();
                        segments.push({ text: input.slice(lt, scan), verbatim: true });
                        pos = scan;
                        continue;
                    }
                    // Normal HTML tag: emit whole tag verbatim (including any quoted attribute containing `<script>`).
                    out += input.slice(lt, openEnd + 1);
                    pos = openEnd + 1;
                    continue;
                }
                // In HTML5 only foreign elements (`<svg ... />`) can self-close; `<script>`, `<style>`, `<noscript>` never self-close.
                if (tagName === "svg" && selfClosingSlash) {
                    pos = openEnd + 1;
                    continue;
                }
                // Skip noise element body in a single forward scan (no backward cursor movement).
                let scan = openEnd + 1;
                let depth = 1;
                const isRawText = RAW_TEXT_NOISE_TAGS.has(tagName);
                while (scan < len && depth > 0) {
                    const nextLt = input.indexOf("<", scan);
                    if (nextLt === -1) {
                        scan = len;
                        break;
                    }
                    if (!isRawText && input.startsWith("<!--", nextLt)) {
                        const endComment = input.indexOf("-->", nextLt + 4);
                        if (endComment === -1) {
                            scan = len;
                            break;
                        }
                        scan = endComment + 3;
                        continue;
                    }
                    if (!isRawText && input.startsWith("<![CDATA[", nextLt)) {
                        const endCdata = input.indexOf("]]>", nextLt + 9);
                        if (endCdata === -1) {
                            scan = len;
                            break;
                        }
                        scan = endCdata + 3;
                        continue;
                    }
                    if (input.charCodeAt(nextLt + 1) === 47 /* / */ && lower.startsWith(tagName, nextLt + 2)) {
                        let closeEnd = nextLt + 2 + tagName.length;
                        while (closeEnd < len && isHtmlSpace(input.charCodeAt(closeEnd)))
                            closeEnd += 1;
                        if (closeEnd < len && input.charCodeAt(closeEnd) === 62 /* > */) {
                            depth -= 1;
                            scan = closeEnd + 1;
                            continue;
                        }
                    }
                    else if (!isRawText && nextLt + 1 < len && lower.charCodeAt(nextLt + 1) >= 97 && lower.charCodeAt(nextLt + 1) <= 122) {
                        let nestedNameEnd = nextLt + 1;
                        while (nestedNameEnd < len && isTagNameChar(input.charCodeAt(nestedNameEnd)))
                            nestedNameEnd += 1;
                        const nestedName = lower.slice(nextLt + 1, nestedNameEnd);
                        const bCode = nestedNameEnd < len ? input.charCodeAt(nestedNameEnd) : -1;
                        if (bCode === 62 || bCode === 47 || isHtmlSpace(bCode)) {
                            const { openEnd: nestedEnd, selfClosingSlash: nestedSelfClosing } = scanOpeningTagEnd(input, nestedNameEnd);
                            if (nestedName === tagName && nestedEnd < len && !(tagName === "svg" && nestedSelfClosing))
                                depth += 1;
                            scan = nestedEnd < len ? nestedEnd + 1 : len;
                            continue;
                        }
                    }
                    scan = nextLt + 1;
                }
                pos = scan;
                continue;
            }
        }
        out += "<";
        pos = lt + 1;
    }
    flushNormal();
    for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        if (!seg.verbatim) {
            seg.text = seg.text
                .replace(/[\u200b\ufeff\u00ad]/gu, "")
                .replace(/\r\n?/gu, "\n")
                .replace(/\n{3,}/gu, "\n\n");
        }
    }
    while (segments.length > 0 && !segments[0].verbatim) {
        segments[0].text = segments[0].text.trimStart();
        if (segments[0].text.length === 0)
            segments.shift();
        else
            break;
    }
    while (segments.length > 0 && !segments[segments.length - 1].verbatim) {
        segments[segments.length - 1].text = segments[segments.length - 1].text.trimEnd();
        if (segments[segments.length - 1].text.length === 0)
            segments.pop();
        else
            break;
    }
    return segments.map((seg) => seg.text).join("");
}
function formatNotebook(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cells))
        return undefined;
    const cells = parsed.cells;
    const parts = [];
    const joinSource = (value) => Array.isArray(value) ? value.map(String).join("") : typeof value === "string" ? value : "";
    for (let i = 0; i < cells.length; i += 1) {
        const cell = cells[i];
        if (!cell || typeof cell !== "object")
            continue;
        const type = String(cell.cell_type ?? "");
        const rawSource = joinSource(cell.source);
        if (type === "markdown") {
            const cleaned = cleanMarkdown(rawSource);
            if (cleaned)
                parts.push(cleaned);
            continue;
        }
        if (type === "raw") {
            const trimmedEnd = trimTrailingNewlines(rawSource);
            if (trimmedEnd.trim())
                parts.push(trimmedEnd);
            continue;
        }
        if (type === "code") {
            // Preserve leading indentation inside code cells; trim only trailing line breaks.
            const codeBody = trimTrailingNewlines(rawSource);
            if (codeBody.trim()) {
                const fence = fenceFor(codeBody);
                parts.push(`${fence}python\n${codeBody}\n${fence}`);
            }
            const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
            const outLines = [];
            for (const entry of outputs) {
                if (!entry || typeof entry !== "object")
                    continue;
                const output = entry;
                if (output.text) {
                    const t = cleanMarkdown(joinSource(output.text));
                    if (t)
                        outLines.push(t);
                }
                else if (output.data && typeof output.data === "object") {
                    const data = output.data;
                    // Prefer rich semantic outputs (Markdown, LaTeX, HTML tables) over `<... object>` text/plain,
                    // falling through to the next MIME type if an earlier one cleans to empty.
                    const mimePriority = ["text/markdown", "text/latex", "text/html", "text/plain"];
                    for (const mime of mimePriority) {
                        if (!data[mime])
                            continue;
                        const rawMime = joinSource(data[mime]);
                        const cleanedMime = mime === "text/html" ? stripHtmlNoise(rawMime) : cleanMarkdown(rawMime);
                        if (cleanedMime) {
                            outLines.push(cleanedMime);
                            break;
                        }
                    }
                    for (const mime of Object.keys(data)) {
                        if (mime.startsWith("image/"))
                            outLines.push(`[${mime} output omitted]`);
                    }
                }
                else if (output.ename || output.evalue) {
                    outLines.push(`${String(output.ename ?? "Error")}: ${String(output.evalue ?? "")}`.trim());
                }
            }
            if (outLines.length > 0)
                parts.push(`Output:\n${outLines.join("\n")}`);
        }
    }
    return parts.length > 0 ? parts.join("\n\n") : undefined;
}
/**
 * The file as tool-result content: an image block for images, the text itself for
 * plain-text files, Markdown for documents when `ai` is given, else a resource_link
 * (or a note, without a uri) saying the model cannot read it.
 */
export async function fileContent(file, options = {}) {
    const extension = file.name.includes(".") ? file.name.split(".").pop().toLowerCase() : "";
    const declared = file.mimeType.split(";")[0].trim().toLowerCase();
    let mimeType = GENERIC_TYPES.has(declared) ? EXTENSION_TYPES[extension] ?? declared : declared;
    if (IMAGE_TYPES.has(mimeType)) {
        if (file.bytes.byteLength <= MAX_IMAGE_BYTES) {
            return { kind: "image", content: [{ type: "image", data: base64(file.bytes), mimeType }] };
        }
        return link(file, mimeType, `${file.name} is larger than the 5 MiB a client accepts for one image.`);
    }
    // Raw UTF-8 CSV is denser than an AI Markdown pipe table and costs zero neurons;
    // non-UTF-8 CSV (e.g. Latin-1, including when declared as text/plain) falls through to the converter,
    // while explicit non-CSV MIME types (such as text/html) are never overridden by a .csv suffix.
    if (mimeType === "text/csv" || (declared === "text/plain" && extension === "csv")) {
        try {
            const csvText = utf8FatalDecoder.decode(file.bytes);
            return { kind: "text", content: [{ type: "text", text: paginateText(csvText, options) }] };
        }
        catch {
            mimeType = "text/csv";
        }
    }
    const document = DOCUMENT_MIME_TYPES.has(mimeType);
    if (document && options.ai) {
        try {
            // Avoid full buffer copy when bytes already span a plain ArrayBuffer.
            const blobPart = file.bytes.buffer instanceof ArrayBuffer
                ? file.bytes
                : file.bytes.slice();
            const blob = new Blob([blobPart], { type: mimeType });
            const result = await options.ai.toMarkdown({ name: file.name, blob }, { conversionOptions: { pdf: { metadata: false } } });
            if (result.format !== "error" && result.data?.trim()) {
                const text = options.clean ? cleanMarkdown(result.data) : result.data;
                if (text.trim()) {
                    return { kind: "markdown", content: [{ type: "text", text: paginateText(text, options) }] };
                }
            }
            return link(file, mimeType, `Could not convert ${file.name} to text${result.error ? `: ${result.error}` : "."}`);
        }
        catch (error) {
            return link(file, mimeType, `Could not convert ${file.name} to text: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // HTML, CSV and XML are documents too, but without a converter their raw text still beats a link.
    if (mimeType.startsWith("text/") || mimeType.endsWith("/json") || mimeType.endsWith("/xml") || TEXT_EXTENSIONS.has(extension)) {
        try {
            let text = utf8FatalDecoder.decode(file.bytes);
            if (options.clean) {
                if (extension === "ipynb") {
                    const formatted = formatNotebook(text);
                    if (formatted)
                        return { kind: "markdown", content: [{ type: "text", text: paginateText(formatted, options) }] };
                }
                else if (mimeType === "text/html" || extension === "html" || extension === "htm") {
                    text = stripHtmlNoise(text);
                }
                else if (mimeType === "text/markdown" || mimeType === "text/x-markdown" || extension === "md" || extension === "markdown") {
                    text = cleanMarkdown(text);
                }
            }
            return { kind: "text", content: [{ type: "text", text: paginateText(text, options) }] };
        }
        catch {
            // Not UTF-8 after all: fall through to a link.
        }
    }
    if (document)
        return link(file, mimeType, `This server cannot convert ${file.name} to text.`);
    return link(file, mimeType, `${file.name} (${mimeType || "unknown type"}) cannot be shown to the model.`);
}
function link(file, mimeType, note) {
    const text = file.uri ? `${note} Open it at ${file.uri}, or download it with the local CLI.` : `${note} Download it with the local CLI.`;
    const content = [{ type: "text", text }];
    if (file.uri)
        content.push({ type: "resource_link", uri: file.uri, name: file.name, mimeType: mimeType || "application/octet-stream" });
    return { kind: "link", content };
}
function base64(bytes) {
    if (typeof Buffer !== "undefined") {
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    }
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return btoa(binary);
}
