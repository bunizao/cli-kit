import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AUTOCOMPLETE_FROM, BACK, CliError, confirm, createUi } from "../dist/index.js";

const DOWN = "[B";
const ENTER = "\r";
const CTRL_C = "";

function collect(stream) {
  let text = "";
  stream.on("data", (chunk) => { text += String(chunk); });
  return () => text;
}

// Clack reads keypresses from the input stream, so a prompt is driven by writing the
// keys a person would press, after the prompt has attached its listener.
function press(input, keys, delay = 0) {
  setTimeout(() => input.write(keys), delay);
}

test("plain path writes completed lines and never prompts", async () => {
  const output = new PassThrough();
  const read = collect(output);
  const ui = createUi({ input: new PassThrough(), output, interactive: false });

  ui.intro("demo");
  ui.step("checking");
  ui.warn("slow site");
  ui.note("line one\nline two", "Plan");
  const spin = ui.spinner();
  spin.start("uploading");
  spin.message("uploading 2 files");
  spin.stop();
  spin.start("deploying");
  spin.error("deploy failed");

  assert.equal(read(), "demo\nchecking\nwarning: slow site\nPlan\nline one\nline two\nuploading 2 files\nerror: deploy failed\n");
  assert.equal(ui.interactive, false);

  await assert.rejects(
    () => ui.select("Which unit?", [{ value: 1, label: "Algebra" }, { value: 2, label: "Biology" }]),
    (error) => error instanceof CliError && error.code === "usage" && error.hint === "Algebra, Biology",
  );
  await assert.rejects(() => ui.confirm("Continue?"), (error) => error instanceof CliError && error.code === "usage");
  await assert.rejects(() => ui.text("Site URL"), (error) => error instanceof CliError && error.code === "usage");
  assert.equal(await ui.text("Site URL", { initial: "https://example.edu" }), "https://example.edu");
});

test("ctrl+c during a spinner reaches the CLI's own SIGINT handler", () => {
  const output = new PassThrough();
  const ui = createUi({ input: new PassThrough(), output, interactive: true });
  const kill = process.kill;
  const killed = [];
  process.kill = (pid, signal) => { killed.push(signal); };
  try {
    let handled = 0;
    const onInterrupt = () => { handled++; };
    process.once("SIGINT", onInterrupt);
    const spin = ui.spinner();
    spin.start("downloading");
    process.emit("SIGINT", "SIGINT");
    assert.equal(handled, 1);
    assert.deepEqual(killed, []);
    assert.equal(process.listenerCount("SIGINT"), 0);

    // Without a handler of the CLI's own, the signal is raised again so the process dies.
    const bare = ui.spinner();
    bare.start("uploading");
    process.emit("SIGINT", "SIGINT");
    assert.deepEqual(killed, ["SIGINT"]);
    assert.equal(process.listenerCount("SIGINT"), 0);

    const done = ui.spinner();
    done.start("deploying");
    done.stop("deployed");
    assert.equal(process.listenerCount("SIGINT"), 0);

    // Aborting the caller's signal stops the spinner, restores the cursor, and cleans up.
    const ac = new AbortController();
    const ttyOut = new PassThrough();
    ttyOut.isTTY = true;
    const readTty = collect(ttyOut);
    const abortUi = createUi({ input: new PassThrough(), output: ttyOut, interactive: true, signal: ac.signal });
    const abortSpin = abortUi.spinner();
    abortSpin.start("waiting");
    ac.abort();
    assert.equal(process.listenerCount("SIGINT"), 0);
    assert.match(readTty(), /\u001b\[\?25h/);
    const afterAbort = readTty().length;
    abortSpin.start("should not start");
    assert.equal(readTty().length, afterAbort);

    // Narrow terminals wrap notes cleanly and erase all wrapped spinner rows on stop.
    const narrow = new PassThrough();
    narrow.columns = 22;
    const readNarrow = collect(narrow);
    const narrowUi = createUi({ input: new PassThrough(), output: narrow, interactive: true });
    narrowUi.note("This is a long note that must wrap neatly on narrow screens", "Plan");
    for (const line of readNarrow().split("\n")) {
      assert.ok(line.length <= 22, `note line exceeded 22 cols: ${JSON.stringify(line)}`);
    }
    const narrowSpin = narrowUi.spinner();
    narrowSpin.start("a".repeat(50));
    narrowSpin.stop("ok");
    assert.match(readNarrow(), /\u001b\[2A\r\u001b\[J/);
  } finally {
    process.kill = kill;
  }
});

test("detects the plain path from the streams", () => {
  assert.equal(createUi({ input: new PassThrough(), output: new PassThrough() }).interactive, false);
});

test("select returns the highlighted choice on enter", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const read = collect(output);
  const ui = createUi({ input, output, interactive: true });

  press(input, DOWN + ENTER);
  const picked = await ui.select("Which unit?", [{ value: "a", label: "Algebra", hint: "ALG-1" }, { value: "b", label: "Biology" }]);

  assert.equal(picked, "b");
  assert.match(read(), /Which unit\?/);
  assert.match(read(), /ALG-1/);
});

test("select filters by typing once the list is long", async () => {
  const input = new PassThrough();
  const ui = createUi({ input, output: new PassThrough(), interactive: true });
  const choices = Array.from({ length: AUTOCOMPLETE_FROM }, (_, i) => ({ value: i, label: i === 5 ? "Zoology" : `Unit ${i}` }));

  press(input, "Zoo");
  press(input, ENTER, 30);
  assert.equal(await ui.select("Which unit?", choices), 5);
});

test("cancelling a prompt is a cancelled error", async () => {
  const input = new PassThrough();
  const ui = createUi({ input, output: new PassThrough(), interactive: true });

  press(input, CTRL_C);
  await assert.rejects(() => ui.confirm("Continue?"), (error) => error instanceof CliError && error.code === "cancelled");
});

test("confirm keeps its non-interactive contract and asks at a terminal", async () => {
  const output = new PassThrough();
  const read = collect(output);
  assert.equal(await confirm({ summary: "remove 2 files" }, { yes: false, dryRun: true, interactive: true, output }), false);
  assert.equal(read(), "remove 2 files\n");
  assert.equal(await confirm({ summary: "x" }, { yes: true, dryRun: false, interactive: false }), true);
  await assert.rejects(
    () => confirm({ summary: "x" }, { yes: false, dryRun: false, interactive: false }),
    (error) => error instanceof CliError && error.code === "usage",
  );

  const input = new PassThrough();
  const asked = new PassThrough();
  const readAsked = collect(asked);
  press(input, "y");
  assert.equal(await confirm({ summary: "remove 2 files" }, { yes: false, dryRun: false, interactive: true, input, output: asked }), true);
  assert.match(readAsked(), /remove 2 files/);
  assert.match(readAsked(), /Continue\?/);
});

test("editor runs the configured command on a temp file and returns what was saved", async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "cli-kit-editor-"));
  const fake = join(dir, "fake-editor");
  writeFileSync(fake, "#!/bin/sh\nprintf 'hello from %s\\n' \"$(basename \"$1\")\" >> \"$1\"\n");
  chmodSync(fake, 0o755);

  const output = new PassThrough();
  const read = collect(output);
  const ui = createUi({ input: new PassThrough(), output, interactive: true, editor: fake });
  assert.equal(await ui.editor("Body", { initial: "# Title\n" }), "# Title\nhello from message.md\n");
  assert.match(read(), /Body: opening .*fake-editor, save and close to continue\./u);

  const failing = join(dir, "failing-editor");
  writeFileSync(failing, "#!/bin/sh\nexit 3\n");
  chmodSync(failing, 0o755);
  await assert.rejects(
    () => createUi({ input: new PassThrough(), output: new PassThrough(), interactive: true, editor: failing }).editor("Body"),
    (error) => error instanceof CliError && error.code === "cancelled",
  );
  await assert.rejects(
    () => createUi({ input: new PassThrough(), output: new PassThrough(), interactive: false }).editor("Body"),
    (error) => error instanceof CliError && error.code === "usage",
  );
});

test("banner paints the art for a person and leaves a pipe the tagline alone", () => {
  const art = "\n  _|\n (_|\n";
  const interactiveOutput = new PassThrough();
  const readInteractive = collect(interactiveOutput);
  createUi({ input: new PassThrough(), output: interactiveOutput, interactive: true, env: { FORCE_COLOR: "1" } }).banner(art, "Demo from the command line.");
  assert.equal(readInteractive(), "[36m  _|[39m\n[36m (_|[39m\n[2mDemo from the command line.[22m\n\n");

  const plainOutput = new PassThrough();
  const readPlain = collect(plainOutput);
  const plain = createUi({ input: new PassThrough(), output: plainOutput, interactive: false });
  plain.banner(art, "Demo from the command line.");
  plain.banner(art);
  assert.equal(readPlain(), "Demo from the command line.\n");
});

test("select searches every typed word and preselects the initial row", async () => {
  const input = new PassThrough();
  const ui = createUi({ input, output: new PassThrough(), interactive: true });
  const choices = [
    { value: "a", label: "Week 4", hint: "ALG1001" },
    { value: "b", label: "Week 5", hint: "ALG1001" },
    { value: "c", label: "Week 5", hint: "BIO2002" },
  ];

  press(input, "5");
  press(input, ENTER, 30);
  assert.equal(await ui.select("Section", [{ value: "x", label: "Week 15" }, ...choices], { search: true }), "b");

  press(input, "1001 week 5");
  press(input, ENTER, 30);
  assert.equal(await ui.select("Section", choices, { search: true }), "b");

  press(input, ENTER);
  assert.equal(await ui.select("Section", choices, { initial: "c" }), "c");
});

test("escape erases the abandoned step and the answer above it", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const read = collect(output);
  const ui = createUi({ input, output, interactive: true });
  const choices = [{ value: 1, label: "Algebra" }, { value: 2, label: "Biology" }];

  press(input, ENTER);
  assert.equal(await ui.select("Unit", choices), 1);
  const before = read().length;
  press(input, "\u001b");
  assert.equal(await ui.select("Section", choices, { back: true }), BACK);
  // Moving up exactly as many rows as both prompts drew lands where the first one began.
  const drawn = read();
  const erase = drawn.slice(before).match(/\u001b\[(\d+)A\r\u001b\[J$/u);
  assert.ok(erase, "ends with an erase back to the first prompt");
  const rows = [...drawn.slice(0, drawn.length - erase[0].length).matchAll(/\u001b\[(\d*)([AB])|\n/gu)]
    .reduce((sum, m) => sum + (m[0] === "\n" ? 1 : (m[2] === "A" ? -1 : 1) * Number(m[1] || 1)), 0);
  assert.equal(Number(erase[1]), rows);

  // Something drawn in between keeps the earlier answer on screen.
  press(input, ENTER);
  await ui.select("Unit", choices);
  ui.warn("Nothing here");
  const mark = read().length;
  press(input, "\u001b");
  await ui.select("Section", choices, { back: true });
  assert.ok(Number(read().slice(mark).match(/\u001b\[(\d+)A\r\u001b\[J$/u)[1]) < rows);
});

test("escape goes back on a back-enabled select and ctrl+c still cancels", async () => {
  const input = new PassThrough();
  const ui = createUi({ input, output: new PassThrough(), interactive: true });
  const choices = [{ value: 1, label: "Algebra" }, { value: 2, label: "Biology" }];

  press(input, "\u001b");
  assert.equal(await ui.select("Unit", choices, { back: true }), BACK);

  press(input, "\u001b");
  await assert.rejects(() => ui.select("Unit", choices), (error) => error instanceof CliError && error.code === "cancelled");

  press(input, CTRL_C);
  await assert.rejects(() => ui.select("Unit", choices, { back: true }), (error) => error instanceof CliError && error.code === "cancelled");
});

test("note wraps CJK text within narrow terminal columns and multiline spinner clears all rows", () => {
  const output = new PassThrough();
  output.columns = 22;
  const read = collect(output);
  const ui = createUi({ input: new PassThrough(), output, interactive: true });

  ui.note("中文".repeat(12), "Plan");
  ui.note(`\u001b[31m${"中文".repeat(12)}\u001b[0m`, "Plan");
  const rendered = read().replace(/\u001b\[[0-9;]*m/gu, "");
  for (const line of rendered.split("\n").filter(Boolean)) {
    let width = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      width += cp >= 0x2e80 && cp <= 0xa4cf ? 2 : 1;
    }
    assert.ok(width <= 22, `line exceeded 22 columns (width=${width}): ${line}`);
  }

  const spinOut = new PassThrough();
  spinOut.isTTY = true;
  spinOut.columns = 21;
  const readSpin = collect(spinOut);
  const spinUi = createUi({ input: new PassThrough(), output: spinOut, interactive: true });
  const s = spinUi.spinner();
  s.start(`line one\n${"中".repeat(21)}`);
  s.stop("done");
  const out = readSpin();
  assert.match(out, /\u001b\[3A\r\u001b\[J/, "wide-character wrapped multiline spinner moves up 3 rows");
  assert.match(out, /\u001b\[\?25h/, "spinner restores cursor on stop");

  const zwjOut = new PassThrough();
  zwjOut.isTTY = true;
  zwjOut.columns = 21;
  const readZwj = collect(zwjOut);
  const zwjUi = createUi({ input: new PassThrough(), output: zwjOut, interactive: true });
  const zwjSpin = zwjUi.spinner();
  zwjSpin.start("👨‍👩‍👧‍👦".repeat(3));
  zwjSpin.stop("done");
  assert.doesNotMatch(readZwj(), /\u001b\[\d+A/, "ZWJ emoji spinner fitting on one row does not move cursor up");

  const flagOut = new PassThrough();
  flagOut.isTTY = true;
  flagOut.columns = 21;
  const readFlag = collect(flagOut);
  const flagUi = createUi({ input: new PassThrough(), output: flagOut, interactive: true });
  const flagSpin = flagUi.spinner();
  flagSpin.start("🇦🇺".repeat(10));
  flagSpin.stop("done");
  assert.match(readFlag(), /\u001b\[1A\r\u001b\[J/, "wrapped flag emoji spinner moves up 1 row before clearing");

  const copyOut = new PassThrough();
  copyOut.isTTY = true;
  copyOut.columns = 21;
  const readCopy = collect(copyOut);
  const copyUi = createUi({ input: new PassThrough(), output: copyOut, interactive: true });
  const copySpin = copyUi.spinner();
  copySpin.start("©".repeat(10));
  copySpin.stop("done");
  copySpin.start("🖥".repeat(10));
  copySpin.stop("done");
  assert.doesNotMatch(readCopy(), /\u001b\[\d+A/, "text-presentation © and 🖥 fit on one row without cursor-up");

  const termOut = new PassThrough();
  termOut.isTTY = true;
  const readTerm = collect(termOut);
  const termUi = createUi({ input: new PassThrough(), output: termOut, interactive: true });
  const termSpin = termUi.spinner();
  let sawSigterm = false;
  const onSigterm = () => { sawSigterm = true; };
  process.on("SIGTERM", onSigterm);
  try {
    termSpin.start("working");
    process.emit("SIGTERM");
    assert.equal(sawSigterm, true);
    assert.match(readTerm(), /\u001b\[\?25h/, "SIGTERM restores hidden cursor");
  } finally {
    process.off("SIGTERM", onSigterm);
  }
});
