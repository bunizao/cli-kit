import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import { insertDefaultVerb } from "../dist/nouns.js";
import { defineCatalog, defineOperation, findOperation, jsonSchema } from "../dist/operations.js";
import { render } from "../dist/output.js";
import { siteIcon } from "../dist/site-icon.js";
import { createTheme, toneOf } from "../dist/theme.js";

test("renderTable handles 70k rows without stack overflow and matches tie-breaking width fit", () => {
  const rows = Array.from({ length: 70000 }, (_, i) => ({ a: i, b: "ok" }));
  const out = render(rows, { format: "table", width: 40 });
  assert.ok(out.startsWith("a      b\n"));

  // Tie-breaking check: natural=[12, 12, 10], width=35 -> gap=4, budget=31, total=34, excess=3 -> [10, 11, 10]
  const tie = [{ a: "a".repeat(12), b: "b".repeat(12), c: "c".repeat(10) }];
  const lines = render(tie, { format: "table", width: 35 }).trimEnd().split("\n");
  assert.equal(lines[1], `${"a".repeat(9)}…  ${"b".repeat(10)}…  ${"c".repeat(10)}`);
});

test("renderTable with theme memoizes tones cleanly across repeated statuses", () => {
  const theme = createTheme(true);
  const rows = [
    { code: "A", status: "Overdue" },
    { code: "B", status: "Overdue" },
    { code: "C", status: "Complete" },
  ];
  const out = render(rows, { format: "table", theme });
  assert.match(out, /\u001b\[31mOverdue\u001b\[39m/);
  assert.match(out, /\u001b\[32mComplete\u001b\[39m/);
});

test("jsonSchema, insertDefaultVerb, and structural catalogs reflect caller mutations immediately", () => {
  const schema = z.object({ id: z.string() });
  const first = jsonSchema(schema, "input");
  first.mutated = true;
  assert.equal("mutated" in jsonSchema(schema, "input"), false);

  const specs = [
    { name: "first", aliases: ["shared"], verbs: ["list"], defaultByArity: { 0: "list" } },
    { name: "second", aliases: ["shared"], verbs: ["show"], defaultByArity: { 0: "show" } },
  ];
  assert.deepEqual(insertDefaultVerb(["shared"], specs), ["first", "list"]);
  specs.push({ name: "third", verbs: ["list"], defaultByArity: { 0: "list" } });
  assert.deepEqual(insertDefaultVerb(["third"], specs), ["third", "list"]);

  const opA = defineOperation({ name: "a", when: "a", what: "A.", input: z.object({}), mutates: false, run: async () => ({}) });
  const opB = defineOperation({ name: "b", when: "b", what: "B.", input: z.object({}), mutates: false, run: async () => ({}) });
  const structural = { source: "demo", operations: [opA] };
  assert.equal(findOperation(structural, "a"), opA);
  structural.operations.push(opB);
  assert.equal(findOperation(structural, "b"), opB);

  // Even inside defineCatalog, renaming a mutable operation stays live-accurate.
  const mutableOp = { ...opA };
  const defined = defineCatalog("demo", [mutableOp]);
  assert.equal(findOperation(defined, "a"), mutableOp);
  mutableOp.name = "renamed";
  assert.equal(findOperation(defined, "a"), undefined);
  assert.equal(findOperation(defined, "renamed"), mutableOp);

  // Tone overrides respect live edits, deletions, and first-key case-insensitive precedence.
  const overrides = { Warn: "warning", warn: "danger" };
  assert.equal(toneOf("WARN", overrides), "warning");
  overrides.Warn = "info";
  assert.equal(toneOf("WARN", overrides), "info");
  delete overrides.Warn;
  assert.equal(toneOf("WARN", overrides), "danger");
});

test("siteIcon aborts losing probes, tolerates sync fetch throws, and does not hang on cloned 404 bodies", async () => {
  let faviconAborted = false;
  const svg = new TextEncoder().encode("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
  const data = await siteIcon("https://abort-probe.example", {
    fetch: (input, init) => {
      const url = String(input);
      if (url.endsWith("/")) {
        return Promise.resolve(new Response('<link rel="icon" type="image/svg+xml" href="/logo.svg">'));
      }
      if (url.endsWith("/logo.svg")) {
        return Promise.resolve(new Response(svg));
      }
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          faviconAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    },
  });
  assert.match(data ?? "", /^data:image\/svg\+xml;base64,/);
  assert.equal(faviconAborted, true);

  // Cloned 404 with unread sibling stream must not hang before probing /favicon.ico.
  const keptOriginals = [];
  const clonedData = await siteIcon("https://cloned-404.example", {
    fetch: (input) => {
      const url = String(input);
      if (url.endsWith("/")) {
        const orig = new Response("not found", { status: 404 });
        keptOriginals.push(orig);
        return Promise.resolve(orig.clone());
      }
      return Promise.resolve(new Response(svg));
    },
  });
  assert.match(clonedData ?? "", /^data:image\/svg\+xml;base64,/);
  assert.equal(keptOriginals.length, 1);

  const syncThrow = await siteIcon("https://sync-throw.example", {
    fetch: () => {
      throw new Error("sync network failure");
    },
  });
  assert.equal(syncThrow, undefined);
});
