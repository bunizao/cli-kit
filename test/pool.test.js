import assert from "node:assert/strict";
import test from "node:test";
import { parse as parseYaml } from "yaml";

import { mapLimit, parseSimpleYaml } from "../dist/pool.js";

test("mapLimit preserves order and caps concurrency with sliding window", async () => {
  let active = 0;
  let maxActive = 0;
  const delays = [30, 5, 25, 5, 10, 1];
  const out = await mapLimit(delays, 3, async (ms, index) => {
    active += 1;
    if (active > maxActive) maxActive = active;
    await new Promise((resolve) => setTimeout(resolve, ms));
    active -= 1;
    return `${index}:${ms}`;
  });
  assert.equal(maxActive, 3);
  assert.deepEqual(out, ["0:30", "1:5", "2:25", "3:5", "4:10", "5:1"]);
  assert.deepEqual(await mapLimit([], 4, async () => 1), []);
});

test("parseSimpleYaml parses flat key-value configs and matches yaml.parse", () => {
  const validCases = [
    "# comment\nbase_url: https://moodle.example.edu\nlimit: 50\nstrict: true\n",
    'region: "au"\nempty: null\nflag: false\ntilde: ~\n',
    "single: 'hello world'\nneg: -12.5\nzero: 0\n",
  ];
  for (const input of validCases) {
    assert.deepEqual(parseSimpleYaml(input), parseYaml(input));
  }
});

test("parseSimpleYaml bails to undefined on empty, unsafe, or non-trivial YAML", () => {
  const bailCases = [
    "",
    "   \n# comment only\n",
    "https://moodle.example.edu\n",
    "foo:bar\n",
    'quote_one: "\n',
    "single_one: '\n",
    'multi_quote: "a" "b"\n',
    "multi_single: 'a' 'b'\n",
    'trailing_comment: "a" # comment\n',
    "tab_comment: value\t# comment\n",
    "bare_comment: # comment\n",
    "nested:\n  a: 1\n",
    "items:\n- a\n- b\n",
    'escaped: "line\\n2"\n',
    "upper_bool: True\n",
    "upper_false: FALSE\n",
    "upper_null: NULL\n",
    "hex: 0x10\n",
    "oct: 0o10\n",
    "sci: 1e5\n",
    "inf: .inf\n",
    "nan: .nan\n",
    "plus: +42\n",
    "plus_dot: +.1\n",
    "dash_item: - item\n",
    "dup: 1\ndup: 2\n",
    "True: first\ntrue: last\n",
    "1: first\n01: last\n",
    "nbsp_num: 123\u00a0\n",
    "tag: !!str 123\n",
    "colon_val: a: b\n",
    "__proto__: bad\n",
    "constructor: bad\n",
    "prototype: bad\n",
  ];
  for (const input of bailCases) {
    assert.equal(parseSimpleYaml(input), undefined, `expected bail for: ${JSON.stringify(input)}`);
  }
});
