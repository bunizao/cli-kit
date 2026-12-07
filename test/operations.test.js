import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import { commandsJson, createProgram, renderSkill } from "../dist/index.js";
import {
  OperationInputError,
  defineCatalog,
  defineOperation,
  findOperation,
  operationIntents,
  operationsFor,
  runOperation,
  toolDefinition,
} from "../dist/operations.js";
import { operationCommand } from "../dist/operation-command.js";

const ref = z.union([z.string().min(1), z.number().int().positive()]).describe("Unit code, name or id");

const due = defineOperation({
  name: "due",
  title: "Deadlines",
  when: "deadlines",
  what: "Items due in a date window.",
  command: "demo due [UNIT] --days 14",
  cost: "small",
  input: z.object({ unit: ref.optional(), days: z.number().int().min(1).default(14), include_done: z.boolean().default(false) }).strict(),
  output: z.object({ due: z.array(z.object({ name: z.string() })), days: z.number() }),
  args: ["unit"],
  mutates: false,
  run: async (client, input) => ({ due: client.due(input.unit), days: input.days }),
});

const submit = defineOperation({
  name: "submit",
  when: "upload assignment files",
  what: "Upload local files into an assignment.",
  input: z.object({ ref, files: z.array(z.string()).default([]), final: z.boolean().default(false), dry_run: z.boolean().default(true) }).strict(),
  args: ["ref", "files"],
  mutates: true,
  destructive: true,
  needsLocalFilesystem: true,
  run: async (_client, input) => ({ planned: input.files, final: input.final, dry_run: input.dry_run }),
});

const client = { due: (unit) => (unit ? [{ name: `${unit} quiz` }] : []) };
const catalog = defineCatalog("demo", [due, submit]);

test("runOperation validates input, applies defaults and checks the output", async () => {
  assert.deepEqual(await runOperation(due, client, { unit: "FIT1" }), { due: [{ name: "FIT1 quiz" }], days: 14 });
  await assert.rejects(runOperation(due, client, { days: 0 }), (error) => {
    assert.ok(error instanceof OperationInputError);
    assert.equal(error.operation, "due");
    assert.match(error.message, /^Invalid input for due: days:/);
    return true;
  });
  const broken = { ...due, run: async () => ({ due: "nope" }) };
  await assert.rejects(runOperation(broken, client, {}), /Invalid output for due/);
});

test("defineCatalog rejects bad names, duplicates and unknown positional arguments", () => {
  assert.throws(() => defineCatalog("demo", [due, due]), /due: duplicate name/);
  assert.throws(() => defineCatalog("demo", [{ ...due, name: "Due-Soon" }]), /names are snake_case/);
  assert.throws(() => defineCatalog("demo", [{ ...due, args: ["course"] }]), /argument "course" is not an input property/);
  assert.throws(() => defineCatalog("demo", [{ ...submit, mutates: false }]), /destructive but not mutates/);
  assert.throws(() => defineCatalog("Demo", [due]), /source "Demo"/);
  assert.equal(findOperation(catalog, "submit"), submit);
});

test("operationsFor drops filesystem Operations on a host without one", () => {
  assert.deepEqual(operationsFor(catalog, { filesystem: false }).map((operation) => operation.name), ["due"]);
  assert.deepEqual(operationsFor(catalog, { filesystem: true }).map((operation) => operation.name), ["due", "submit"]);
});

test("toolDefinition renders JSON Schema, prose and annotations", () => {
  const tool = toolDefinition(due, { prefix: "demo_" });
  assert.equal(tool.name, "demo_due");
  assert.equal(tool.title, "Deadlines");
  assert.equal(tool.description, 'Items due in a date window. Use when the user says "deadlines". Cost: small.');
  assert.equal(tool.inputSchema.type, "object");
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["unit", "days", "include_done"]);
  assert.equal(tool.outputSchema.type, "object");
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(toolDefinition(submit, { openWorld: true }).annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.equal(toolDefinition(submit).outputSchema, undefined);
  assert.equal(toolDefinition({ ...submit, description: "Upload files. Use only when asked." }).description, "Upload files. Use only when asked.");
});

test("operationIntents feeds renderSkill", () => {
  const intents = operationIntents(catalog.operations);
  assert.deepEqual(intents[0], { tool: "due", when: "deadlines", what: "Items due in a date window.", command: "demo due [UNIT] --days 14", cost: "small" });
  const program = createProgram({ name: "demo", version: "1.0.0", description: "Demo CLI" });
  program.addCommand(operationCommand(due, { action: () => {} }));
  const skill = renderSkill({ name: "demo-cli", description: "Reads a demo site.", useWhen: "the user mentions the demo", title: "Demo", intents, mcpServer: "demo", program: commandsJson(program) });
  assert.match(skill, /deadlines/);
  assert.match(skill, /demo:submit/);
});

test("operationCommand parses arguments and options into the Operation's input", async () => {
  const seen = [];
  const program = createProgram({ name: "demo", version: "1.0.0", description: "Demo CLI" });
  program.exitOverride();
  for (const operation of catalog.operations) {
    program.addCommand(operationCommand(operation, { action: async (input, op) => seen.push([op.name, await runOperation(op, client, input)]) }));
  }
  await program.parseAsync(["due", "FIT1", "--days", "7", "--include-done"], { from: "user" });
  await program.parseAsync(["due"], { from: "user" });
  await program.parseAsync(["submit", "42", "a.pdf", "b.pdf", "--final", "--no-dry-run"], { from: "user" });
  assert.deepEqual(seen, [
    ["due", { due: [{ name: "FIT1 quiz" }], days: 7 }],
    ["due", { due: [], days: 14 }],
    ["submit", { planned: ["a.pdf", "b.pdf"], final: true, dry_run: false }],
  ]);
  const described = commandsJson(program).commands;
  assert.equal(described.find((command) => command.name === "submit")?.mutating, true);
  assert.equal(described.find((command) => command.name === "due")?.mutating, false);
});

test("the operations module imports no commander, so a Worker bundle stays free of Node builtins", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../dist/operations.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from "commander"/);
});

test("findOperation returns the first matching operation even after in-place rename", () => {
  const first = defineOperation({ name: "alpha", when: "a", what: "A.", input: z.object({}), mutates: false, run: async () => ({}) });
  const second = defineOperation({ name: "beta", when: "b", what: "B.", input: z.object({}), mutates: false, run: async () => ({}) });
  const cat = defineCatalog("demo", [first, second]);
  first.name = "beta";
  assert.equal(findOperation(cat, "beta"), first);
});
