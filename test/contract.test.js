import assert from "node:assert/strict";
import test from "node:test";

import {
  CliError,
  ERROR_CODES,
  EXIT_CODES,
  GRADE_STATUSES,
  SHARED_NOUNS,
  VERBS,
  createTheme,
  exitCodeFor,
  normalizeError,
  render,
  reportError,
  resolveFormat,
  toneOf,
} from "../dist/index.js";

test("exports the versioned CLI contract", () => {
  assert.deepEqual(VERBS, ["list", "show", "read", "get", "search", "send", "submit", "set", "mark-read"]);
  assert.deepEqual(ERROR_CODES, ["usage", "auth", "config", "not_found", "upstream", "network", "cancelled", "unexpected"]);
  assert.deepEqual(EXIT_CODES, { usage: 2, auth: 3, config: 1, not_found: 4, upstream: 5, network: 1, cancelled: 130, unexpected: 1 });
  assert.equal(exitCodeFor("auth"), 3);
  assert.deepEqual(Object.keys(SHARED_NOUNS), ["courses", "grades"]);
  assert.deepEqual(SHARED_NOUNS.courses.aliases, ["units", "projects"]);
  assert.deepEqual(GRADE_STATUSES, ["graded", "ungraded", "unreleased", "not_submitted", "unavailable"]);
});

test("resolveFormat applies explicit flags and TTY defaults", () => {
  assert.equal(resolveFormat({}, true), "table");
  assert.equal(resolveFormat({}, false), "json");
  assert.equal(resolveFormat({ yaml: true }, true), "yaml");
  assert.throws(() => resolveFormat({ json: true, table: true }, true), /mutually exclusive/);
});

test("render filters top-level fields", () => {
  assert.equal(render([{ id: 1, name: "Ada", secret: true }], { format: "json", fields: ["id", "name"] }), '[\n  {\n    "id": 1,\n    "name": "Ada"\n  }\n]\n');
});

test("reportError renders one structured envelope", () => {
  const result = reportError(new CliError("auth", "Session expired.", "Log in again."), "json");
  assert.equal(result.exitCode, 3);
  assert.deepEqual(JSON.parse(result.text), {
    ok: false,
    error: { code: "auth", message: "Session expired.", hint: "Log in again." },
    exit_code: 3,
  });
});

test("normalizeError maps commander failures to usage", () => {
  const error = Object.assign(new Error("error: unknown command 'wat'"), { code: "commander.unknownCommand" });
  assert.deepEqual(normalizeError(error), new CliError("usage", "unknown command 'wat'"));
});

test("a table keeps every column, including those the first row omits", () => {
  const rows = [{ id: 1, title: "first" }, { id: 2, title: "second", due: "2026-09-20" }];
  const lines = render(rows, { format: "table" }).trimEnd().split("\n");
  assert.equal(lines[0], "id  title   due");
  assert.equal(lines[1], "1   first");
  assert.equal(lines[2], "2   second  2026-09-20");
});

test("a table fits the terminal width by truncating, never by dropping a column", () => {
  const rows = [{ id: 1, body: "x".repeat(120), tail: "keep" }];
  const lines = render(rows, { format: "table", width: 40 }).trimEnd().split("\n");
  for (const line of lines) assert.ok(line.length <= 40, `"${line}" is ${line.length} wide`);
  assert.ok(lines[0].includes("tail"));
  assert.ok(lines[1].endsWith("keep"));
  assert.ok(lines[1].includes("…"));
});

test("a table flattens nested values instead of printing JSON in a cell", () => {
  const rows = [{ flags: ["pinned", "answered"], counts: { votes: 1, views: 171, stars: null } }];
  const body = render(rows, { format: "table" }).trimEnd().split("\n")[1];
  assert.equal(body, "pinned, answered  votes=1 views=171");
});

test("render emits compact JSON when the caller is not a terminal", () => {
  assert.equal(render([{ id: 1 }], { format: "json", pretty: false }), '[{"id":1}]\n');
});

test("a column key may reach into a nested object", () => {
  const rows = [{ id: 1, unit: { code: "CS101", name: "Systems" } }];
  const columns = [["id", "id"], ["unit.code", "code"]];
  assert.equal(render(rows, { format: "table", columns }).trimEnd(), "id  code\n1   CS101");
});

test("a themed table dims the header, keys the first column and colours status words", () => {
  const theme = createTheme(true);
  const rows = [{ code: "UNIT1", name: "Unit A", status: "Overdue" }, { code: "UNIT2", name: "Unit B", status: "Complete" }];
  const [header, first, second] = render(rows, { format: "table", theme }).trimEnd().split("\n");
  assert.equal(header, "[2mcode [22m  [2mname  [22m  [2mstatus[22m");
  assert.equal(first, "[36mUNIT1[39m  Unit A  [31mOverdue[39m");
  assert.equal(second, "[36mUNIT2[39m  Unit B  [32mComplete[39m");
  // Overrides win over the shared vocabulary; an unthemed render stays byte-identical to before.
  assert.match(render(rows, { format: "table", theme, tones: { overdue: "muted" } }), /\[2mOverdue\[22m/u);
  assert.equal(render(rows, { format: "table" }), "code   name    status\nUNIT1  Unit A  Overdue\nUNIT2  Unit B  Complete\n");
  assert.doesNotMatch(render(rows, { format: "table", theme: createTheme(false) }), //u);
});

test("toneOf reads the shared status vocabulary and negations", () => {
  assert.equal(toneOf("Submitted for grading"), "success");
  assert.equal(toneOf("Not graded"), "muted");
  assert.equal(toneOf("Draft (not submitted)"), "muted");
  assert.equal(toneOf("3 days overdue"), "danger");
  assert.equal(toneOf("Working On It"), "warning");
  assert.equal(toneOf("announcement"), "accent");
  assert.equal(toneOf("question"), "info");
  assert.equal(toneOf("Unit A"), undefined);
  assert.deepEqual(
    ["graded", "ungraded", "unreleased", "not_submitted", "unavailable"].map((status) => toneOf(status)),
    ["success", "muted", "warning", "muted", "danger"],
  );
  assert.equal(toneOf("Rediscuss", { rediscuss: "warning" }), "warning");
});

test("render handles sparse rows without throwing and fitWidths scales linearly on equal columns", () => {
  const sparse = new Array(2);
  sparse[1] = { name: "Bob" };
  const table = render(sparse, { format: "table", columns: [["name", "Name"]] });
  assert.equal(table, "Name\n\nBob\n");
  assert.equal(render(sparse, { format: "table" }), "name\n\nBob\n");

  const cols8k = Array.from({ length: 8000 }, (_, i) => [`c${i}`, "NineChars"]);
  const row8k = Object.fromEntries(cols8k.map(([k]) => [k, "NineChars"]));
  const t0 = performance.now();
  render([row8k], { format: "table", columns: cols8k, width: 8000 * 11 - 3 });
  const d8 = performance.now() - t0;
  assert.ok(d8 < 500, `8000 equal columns took ${d8.toFixed(1)}ms`);
});
