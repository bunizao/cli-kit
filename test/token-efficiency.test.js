import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import { fileContent, cleanMarkdown } from "../dist/file-content.js";
import { CliError, commandsJson, createProgram, render, renderTsv, reportError, stripEmptyValues } from "../dist/index.js";
import { defineOperation, jsonSchema, toolDefinition } from "../dist/operations.js";

test("jsonSchema stays unmodified and toolDefinition supports opt-in outputSchema and $schema omission safely", () => {
  const op = defineOperation({
    name: "list_items",
    when: "list items",
    what: "List items.",
    input: z.object({
      limit: z.number().int().max(Number.MAX_SAFE_INTEGER).default(20),
      status: z.enum(["open", "closed"]).optional(),
    }).strict(),
    output: z.object({
      items: z.array(z.object({ id: z.number().int(), title: z.string() })),
    }),
    mutates: false,
    run: async () => ({ items: [] }),
  });

  // jsonSchema() preserves full converter output including $schema, maximum, and strict constraints
  const draft07 = jsonSchema(op.input, "input", "draft-07");
  assert.ok("$schema" in draft07);
  assert.equal(draft07.additionalProperties, false);
  assert.equal(draft07.properties.limit.maximum, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(draft07.properties.status, { type: "string", enum: ["open", "closed"] });

  const withOut = toolDefinition(op);
  assert.ok(withOut.outputSchema);
  assert.ok("$schema" in withOut.inputSchema);

  const compactTool = toolDefinition(op, { includeOutputSchema: false, omitSchemaUrl: true });
  assert.equal(compactTool.outputSchema, undefined);
  assert.equal("$schema" in compactTool.inputSchema, false);
  assert.equal(compactTool.inputSchema.properties.limit.maximum, Number.MAX_SAFE_INTEGER);
  assert.ok(JSON.stringify(compactTool).length < JSON.stringify(withOut).length);

  // omitSchemaUrl preserves own __proto__ keys without mutating prototype
  const customSchema = {
    "~standard": {
      version: 1,
      vendor: "custom",
      validate: (v) => ({ value: v }),
      jsonSchema: {
        input: () => {
          const obj = { $schema: "https://example.invalid/schema", type: "object" };
          Object.defineProperty(obj, "__proto__", { value: { kept: true }, enumerable: true, configurable: true, writable: true });
          return obj;
        },
        output: () => ({ type: "object" }),
      },
    },
  };
  const customOp = defineOperation({ name: "custom", when: "c", what: "C.", input: customSchema, mutates: false, run: async () => ({}) });
  const customTool = toolDefinition(customOp, { omitSchemaUrl: true });
  assert.equal(Object.hasOwn(customTool.inputSchema, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(customTool.inputSchema), Object.prototype);
});

test("fileContent keeps raw text by default, falls back to converter for non-UTF-8 CSV, and cleans safely when opted in", async () => {
  // 1. Default behavior preserves raw text & result kind untouched
  const rawNb = '{"cells":[{"cell_type":"markdown","source":["# Raw"]}]}';
  const defaultNb = await fileContent({ name: "raw.ipynb", mimeType: "application/octet-stream", bytes: new TextEncoder().encode(rawNb) });
  assert.equal(defaultNb.kind, "text");
  assert.equal(defaultNb.content[0].text, rawNb);

  // 2. Clean Markdown preserves hard breaks, fenced code verbatim (CRLF, blank lines, trailing spaces in unclosed fence), ZWJ emoji, and inline `<!--`
  const hugeImg = `data:image/png;base64,${"A".repeat(40_000)}`;
  const bareImg = `data:image/png;base64,${"B".repeat(100)}`;
  const dirtyMd = `# Title \n\nLine 1  \nLine 2\n\n<!-- PAGE_BREAK -->\n\n\nHello\u200b 👨‍👩‍👧‍👦\u00a0! Inline \`<!--\` stays.\n![diagram](${hugeImg})\n${bareImg}\n\nThe exam is on 12 Oct.\n\n\`\`\`html\r\n<!-- kept inside code fence -->   \r\n\r\n\r\n\`\`\`\n\n\nEnd`;
  const cleaned = cleanMarkdown(dirtyMd);
  assert.equal(
    cleaned,
    "# Title\n\nLine 1  \nLine 2\n\nHello 👨‍👩‍👧‍👦 ! Inline `<!--` stays.\n[image: diagram]\n[inline image omitted]\n\nThe exam is on 12 Oct.\n\n```html\r\n<!-- kept inside code fence -->   \r\n\r\n\r\n```\n\nEnd",
  );
  // Unclosed fence preserves trailing spaces and blank lines verbatim; closed fence at EOF keeps its final CRLF; blockquote-prefixed fences stay verbatim; 4-space indented backticks never open or close a fence
  assert.equal(cleanMarkdown("```txt\r\nkeep trailing   \r\n\r\n"), "```txt\r\nkeep trailing   \r\n\r\n");
  assert.equal(cleanMarkdown("```js\r\nconst x = 1;\r\n```\r\n"), "```js\r\nconst x = 1;\r\n```\r\n");
  assert.equal(cleanMarkdown("> ```html\r\n> <!-- keep -->\r\n> ```\r\n"), "> ```html\r\n> <!-- keep -->\r\n> ```\r\n");
  assert.equal(cleanMarkdown("```md\n    ```\n<!-- keep -->\n```"), "```md\n    ```\n<!-- keep -->\n```");
  assert.equal(cleanMarkdown(`    \`\`\`\n![big](data:image/png;base64,${"A".repeat(120)})`), "    ```\n[image: big]");
  assert.equal(
    cleanMarkdown("100. Example\n\n     ```html\n     <!-- keep me -->\n     ```"),
    "100. Example\n\n     ```html\n     <!-- keep me -->\n     ```",
  );
  assert.equal(
    cleanMarkdown("- > ```html\n  > <!-- keep me -->\n  > ```"),
    "- > ```html\n  > <!-- keep me -->\n  > ```",
  );
  assert.equal(
    cleanMarkdown("- > ```html\n\t> <!-- keep me -->\n\t> ```"),
    "- > ```html\n\t> <!-- keep me -->\n\t> ```",
  );
  assert.equal(
    cleanMarkdown("> - ```html\n>\t<!-- keep me -->\n>\t```"),
    "> - ```html\n>\t<!-- keep me -->\n>\t```",
  );
  assert.equal(
    cleanMarkdown("<!--\n```\nhidden\n```\n-->\n# After"),
    "# After",
  );
  assert.equal(
    cleanMarkdown("Example: `<!--\nliteral`\n\n# After"),
    "Example: `<!--\nliteral`\n\n# After",
  );

  // 3. Strictly linear-time resilience (including interior space runs), Unicode İ offsets, and >512 KiB inputs without tail leaks
  const t0 = performance.now();
  cleanMarkdown("![a](data:image/png;base64,short ".repeat(4000));
  cleanMarkdown(`${"![a"}${"](data:image/png;base64,short ".repeat(4000)}`);
  cleanMarkdown(`${"`".repeat(1)} a `.repeat(8000) + "<!-- c -->");
  cleanMarkdown(`left${" ".repeat(16_000)}right`);
  const cleanMs = performance.now() - t0;
  assert.ok(cleanMs < 200, `cleanMarkdown took ${cleanMs}ms on adversarial inputs`);

  assert.equal(cleanMarkdown(`İ ![a](data:image/png;base64,${"A".repeat(120)})`), "İ [image: a]");
  const giantImgMd = `Before ![big](data:image/png;base64,${"A".repeat(600_000)}) After`;
  assert.equal(cleanMarkdown(giantImgMd), "Before [image: big] After");

  // 4. UTF-8 CSV stays raw text; Latin-1 non-UTF-8 CSV falls back to configured AI converter even when declared text/plain
  let aiCalls = 0;
  const ai = {
    async toMarkdown() {
      aiCalls += 1;
      return { format: "markdown", data: "| name |\n| - |\n| Café |" };
    },
  };
  const utf8Csv = await fileContent({ name: "grades.csv", mimeType: "text/csv", bytes: new TextEncoder().encode("a,b\n1,2\n") }, { ai });
  assert.equal(aiCalls, 0);
  assert.equal(utf8Csv.kind, "text");

  const latin1Csv = await fileContent({ name: "grades.csv", mimeType: "text/plain", bytes: new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x0a]) }, { ai });
  assert.equal(aiCalls, 1);
  assert.equal(latin1Csv.kind, "markdown");
  assert.match(latin1Csv.content[0].text, /Café/);

  // Explicit text/html MIME is never overridden by a .csv filename suffix
  const htmlNamedCsv = await fileContent(
    { name: "report.csv", mimeType: "text/html", bytes: new TextEncoder().encode("<script>evil()</script><p>Real</p>") },
    { ai, clean: true },
  );
  assert.equal(aiCalls, 2);
  assert.equal(htmlNamedCsv.kind, "markdown");

  // 5. Opt-in notebook cleanup preserves leading code indentation, prefers rich markdown/html over `<DataFrame>` text/plain, strips base64 PNG plots, keeps raw cells & dynamic fences
  const nb = JSON.stringify({
    cells: [
      { cell_type: "markdown", source: ["# Lab 1\n"] },
      { cell_type: "raw", source: ["RAW NOTE"] },
      {
        cell_type: "code",
        source: ['    def indented():\n        s = """```md```"""\n        return 42\n'],
        outputs: [
          null,
          { output_type: "display_data", data: { "text/plain": ["<IPython.core.display.Markdown object>"], "text/markdown": ["**Rich** result"] } },
          { output_type: "execute_result", data: { "text/markdown": ["   \n"], "text/plain": ["<DataFrame>"], "text/html": ["<table><tr><td>42</td></tr></table><textarea><!-- literal --></textarea>"] } },
          { output_type: "display_data", data: { "image/png": "B".repeat(60_000), "text/plain": ["<Figure>"] } },
        ],
      },
    ],
  });
  const nbRes = await fileContent({ name: "lab1.ipynb", mimeType: "application/octet-stream", bytes: new TextEncoder().encode(nb) }, { clean: true });
  assert.equal(nbRes.kind, "markdown");
  assert.match(nbRes.content[0].text, /\*\*Rich\*\* result/);
  assert.doesNotMatch(nbRes.content[0].text, /Markdown object/);
  assert.match(nbRes.content[0].text, /<table><tr><td>42<\/td><\/tr><\/table><textarea><!-- literal --><\/textarea>/);
  assert.doesNotMatch(nbRes.content[0].text, /<DataFrame>/);
  assert.match(nbRes.content[0].text, /````python\n    def indented\(\):/);
  assert.match(nbRes.content[0].text, /RAW NOTE/);
  assert.match(nbRes.content[0].text, /\[image\/png output omitted\]/);

  // Clean Markdown applies when MIME is text/markdown even without a .md filename suffix
  const readmeNoExt = await fileContent(
    { name: "README", mimeType: "text/markdown", bytes: new TextEncoder().encode(`Hi ![big](data:image/png;base64,${"A".repeat(600_000)})`) },
    { clean: true },
  );
  assert.equal(readmeNoExt.content[0].text, "Hi [image: big]");

  // 6. Opt-in HTML cleanup respects quoted attributes, comments inside `<svg>`, byte-verbatim `<textarea>`/`<title>` RCDATA, Unicode İ offsets, and >512 KiB scripts
  const trickyHtml = '<!-- <script> --><div title="<script>">Visible paragraph</div><textarea name=notes/>a\r\n\r\n\r\nb\u00ad Literal <script>hello</script><!-- literal --></textarea><title>A\u00adB</title><style data-x=x/>body{color:red}</style><script>İ</script><svg data-x= x/><g/></svg><svg><svg data-x=x/><g/></svg><g/></svg><svg><![CDATA[</svg>]]><path/></svg><svg><!-- </svg> --><g data-x="</svg>"><path d="M0 0"/></g></svg><p>After</p>';
  const htmlRes = await fileContent({ name: "page.html", mimeType: "text/html", bytes: new TextEncoder().encode(trickyHtml) }, { clean: true });
  assert.equal(htmlRes.content[0].text, '<div title="<script>">Visible paragraph</div><textarea name=notes/>a\r\n\r\n\r\nb\u00ad Literal <script>hello</script><!-- literal --></textarea><title>A\u00adB</title><p>After</p>');

  const giantScript = `<script>${"x".repeat(600_000)}</script><p>Kept</p>`;
  const giantHtmlRes = await fileContent({ name: "big.html", mimeType: "text/html", bytes: new TextEncoder().encode(giantScript) }, { clean: true });
  assert.equal(giantHtmlRes.content[0].text, "<p>Kept</p>");

  const t1 = performance.now();
  await fileContent({ name: "bad.html", mimeType: "text/html", bytes: new TextEncoder().encode("<script>".repeat(8000)) }, { clean: true });
  await fileContent({ name: "bad2.html", mimeType: "text/html", bytes: new TextEncoder().encode("<svg>".repeat(8000)) }, { clean: true });
  const htmlMs = performance.now() - t1;
  assert.ok(htmlMs < 200, `stripHtmlNoise took ${htmlMs}ms on adversarial unclosed tags`);

  // 7. Outline & pagination + degenerate maxChars/offset/surrogate handling
  const longDoc = `# Section 1\n\n${"Line A\n".repeat(40)}\n## Section 2\n\n${"Line B\n".repeat(40)}`;
  const outlineRes = await fileContent({ name: "guide.md", mimeType: "text/markdown", bytes: new TextEncoder().encode(longDoc) }, { outline: true });
  assert.match(outlineRes.content[0].text, /L1: # Section 1/);
  assert.match(outlineRes.content[0].text, /## Section 2/);

  const pagedOutline = await fileContent({ name: "ab.md", mimeType: "text/markdown", bytes: new TextEncoder().encode("# A\n# B\n") }, { outline: true, maxChars: 1, offset: 4 });
  assert.ok(pagedOutline.content[0].text.startsWith("#\n\n[Truncated: showing chars 4..5"));

  const crlfOutline = await fileContent(
    { name: "crlf.md", mimeType: "text/markdown", bytes: new TextEncoder().encode("# Before\r\n```txt\r\n# Inside\r\n```\r\n# After\r\n") },
    { clean: true, outline: true },
  );
  assert.match(crlfOutline.content[0].text, /# Before/);
  assert.doesNotMatch(crlfOutline.content[0].text, /# Inside/);
  assert.match(crlfOutline.content[0].text, /# After/);

  const listFenceOutline = await fileContent(
    { name: "list.md", mimeType: "text/markdown", bytes: new TextEncoder().encode("# Start\n\n- ```md\n  # Fake\n  ```\n\n<!--\n# Hidden\n-->\n# Real") },
    { clean: true, outline: true },
  );
  assert.match(listFenceOutline.content[0].text, /# Start/);
  assert.doesNotMatch(listFenceOutline.content[0].text, /# Fake/);
  assert.doesNotMatch(listFenceOutline.content[0].text, /# Hidden/);
  assert.match(listFenceOutline.content[0].text, /# Real/);

  const rawCommentOutline = await fileContent(
    { name: "comment.md", mimeType: "text/markdown", bytes: new TextEncoder().encode("# Start\n<!--\n# Fake\n-->\n# After") },
    { outline: true },
  );
  assert.match(rawCommentOutline.content[0].text, /# Start/);
  assert.doesNotMatch(rawCommentOutline.content[0].text, /# Fake/);
  assert.match(rawCommentOutline.content[0].text, /# After/);

  const page1 = await fileContent({ name: "guide.md", mimeType: "text/markdown", bytes: new TextEncoder().encode(longDoc) }, { maxChars: 120 });
  assert.match(page1.content[0].text, /\[Truncated: showing chars 0\.\.\d+ of \d+; pass offset=\d+ to continue\]$/);

  const fracMax = await fileContent({ name: "a.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("abc") }, { maxChars: 0.5, offset: Number.NaN });
  assert.equal(fracMax.content[0].text, "abc");

  const emojiSlice = await fileContent({ name: "e.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("🦄hello") }, { maxChars: 1 });
  assert.ok(emojiSlice.content[0].text.startsWith("🦄\n\n[Truncated:"));
});

test("render preserves literal fields by default, supports opt-in fieldPaths/excludeFields/omitEmpty/TSV, and reportError handles json/tsv", () => {
  // Literal keys like "-flag" and "unit.code" work verbatim by default (no accidental exclusion or traversal)
  const literal = { "-flag": true, flag: false, "unit.code": "LIT", unit: { code: "NESTED" }, profile: "raw-string" };
  assert.deepEqual(JSON.parse(render(literal, { format: "json", pretty: false, fields: ["-flag", "unit.code"] })), { "-flag": true, "unit.code": "LIT" });

  // Opt-in dot-paths omit non-traversable descendants (string profile and primitive arrays)
  assert.deepEqual(
    JSON.parse(render({ ...literal, row: ["raw", 1] }, { format: "json", pretty: false, fields: ["unit.code", "profile.name", "row.name"], fieldPaths: true })),
    { unit: { code: "NESTED" } },
  );

  // Excluding a nonexistent nested path from a Date preserves the Date instead of replacing it with {}
  const created = new Date("2026-04-01T00:00:00.000Z");
  assert.deepEqual(
    JSON.parse(render({ created }, { format: "json", pretty: false, excludeFields: ["created.timezone"], fieldPaths: true })),
    { created: created.toISOString() },
  );

  const payload = {
    total: 2,
    due: [
      { id: 1, name: "A1", unit: { code: "FIT1", extra: "drop" }, raw: "huge", note: null, tags: [] },
      { id: 2, name: "A2", unit: { code: "FIT2", extra: "drop" }, raw: "huge", note: "", meta: {} },
    ],
  };

  assert.deepEqual(
    JSON.parse(render(payload, { format: "json", pretty: false, fields: ["due.name", "due.unit.code", "total"], fieldPaths: true })),
    { due: [{ name: "A1", unit: { code: "FIT1" } }, { name: "A2", unit: { code: "FIT2" } }], total: 2 },
  );

  assert.deepEqual(
    JSON.parse(render(payload.due, { format: "json", pretty: false, excludeFields: ["raw", "unit.extra"], fieldPaths: true, omitEmpty: true })),
    [
      { id: 1, name: "A1", unit: { code: "FIT1" } },
      { id: 2, name: "A2", unit: { code: "FIT2" } },
    ],
  );

  // Never leak Object.prototype properties, preserve inherited class getters, and never leak unrequested fields on class instances or top-level scalar arrays
  assert.deepEqual(JSON.parse(render({ id: 1 }, { format: "json", pretty: false, fields: ["toString", "id"] })), { id: 1 });
  class AccountRecord {
    account = { id: 7 };
    secret = "top-secret";
    get computed() { return "derived"; }
    get toString() { return "custom"; }
  }
  const inst = new AccountRecord();
  assert.deepEqual(JSON.parse(render(inst, { format: "json", pretty: false, fields: ["computed", "toString"] })), { computed: "derived", toString: "custom" });
  assert.deepEqual(JSON.parse(render(inst, { format: "json", pretty: false, fields: ["account.id"], fieldPaths: true })), { account: { id: 7 } });
  assert.deepEqual(JSON.parse(render(["raw", 1], { format: "json", pretty: false, fields: ["name"], fieldPaths: true })), []);
  assert.deepEqual(JSON.parse(render(["raw", 1], { format: "json", pretty: false, fields: ["."], fieldPaths: true })), []);

  class CustomError extends Error {
    secret = "hidden";
    code = "E_FAIL";
  }
  const customErr = new CustomError("boom");
  assert.deepEqual(JSON.parse(render(customErr, { format: "json", pretty: false, excludeFields: ["secret"], fieldPaths: true })), { code: "E_FAIL" });
  class ApiError extends Error {
    #secret = "private";
    code = "E_TEST";
    toJSON() {
      return { code: this.code, secret: this.#secret };
    }
  }
  assert.deepEqual(JSON.parse(render(new ApiError("oops"), { format: "json", pretty: false, excludeFields: ["secret"] })), { code: "E_TEST" });
  assert.deepEqual(JSON.parse(render(new ApiError("oops"), { format: "json", pretty: false, excludeFields: ["secret"], fieldPaths: true })), { code: "E_TEST" });
  const plainToJson = { toJSON() { return { code: "ERR", secret: "hidden" }; } };
  assert.deepEqual(JSON.parse(render(plainToJson, { format: "json", pretty: false, excludeFields: ["secret"] })), { code: "ERR" });
  assert.deepEqual(JSON.parse(render(plainToJson, { format: "json", pretty: false, excludeFields: ["secret"], fieldPaths: true })), { code: "ERR" });
  assert.deepEqual(
    JSON.parse(render(Object.assign(new Error("oops"), { code: "E_TEST", secret: "private" }), { format: "json", pretty: false, fields: ["code"] })),
    { code: "E_TEST" },
  );

  // renderTsv handles sparse rows cleanly without throwing
  const sparseRows = new Array(2);
  sparseRows[1] = { name: "Bob" };
  assert.equal(renderTsv(sparseRows), "name\n\nBob\n");
  assert.equal(renderTsv(sparseRows, { columns: [["name", "Name"]] }), "Name\n\nBob\n");

  // stripEmptyValues preserves Date and non-plain objects
  const dt = new Date("2026-04-01T00:00:00.000Z");
  assert.deepEqual(stripEmptyValues({ a: 1, at: dt, b: null, c: "", d: [], e: { nested: null } }), { a: 1, at: dt });

  // renderTsv escapes tabs, CR, and LF on both records and scalar rows while OutputFormat remains 3-way ("table"|"json"|"yaml")
  const tsv = renderTsv([{ id: 1, title: "Hello\tworld\rnext", status: "Done" }]);
  assert.equal(tsv, "id\ttitle\tstatus\n1\tHello world next\tDone\n");
  assert.equal(renderTsv(["a\tb\rc\nd"]), "a b c d\n");

  const err = reportError(new CliError("usage", "Bad flag."), "json");
  assert.equal(err.text.includes("\n  "), false);
  assert.equal(JSON.parse(err.text).error.code, "usage");
});

test("commandsJson compact mode omits empty defaults and piped help omits alignment padding", () => {
  const program = createProgram({ name: "demo", version: "1.0.0", description: "Demo CLI." });
  const courses = program.command("courses").description("Courses.");
  courses.command("list").description("List courses.");
  const full = JSON.stringify(commandsJson(program));
  const compact = JSON.stringify(commandsJson(program, { compact: true }));
  assert.ok(compact.length < full.length * 0.75, `expected >=25% shrink, got ${compact.length} vs ${full.length}`);

  let pipedHelp = "";
  program.configureOutput({ writeOut: (chunk) => { pipedHelp += chunk; }, getOutHasColors: () => false, getOutHelpWidth: () => undefined });
  program.outputHelp();
  assert.doesNotMatch(pipedHelp, /--json {3,}/);
  assert.match(pipedHelp, /  --json  Emit JSON/);
});
