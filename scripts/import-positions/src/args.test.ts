import assert from "node:assert/strict";
import { test } from "node:test";
import { ArgError, countFlag, hasFlag, rejectUnknownFlags } from "./args.js";

test("a count flag: its number, the fallback when absent, an error when wrong", () => {
  assert.equal(countFlag(["--stop-after", "3"], "stop-after", Infinity), 3);
  assert.equal(countFlag([], "stop-after", Infinity), Infinity);
  assert.equal(countFlag(["--other", "3"], "stop-after", 7), 7);
  // Missing, not a number, zero, negative, a fraction, another flag in its place: all refused.
  for (const argv of [["--stop-after"], ["--stop-after", "two"], ["--stop-after", "0"], ["--stop-after", "-1"], ["--stop-after", "1.5"], ["--stop-after", "--check"], ["--stop-after", ""]]) {
    assert.throws(() => countFlag(argv, "stop-after", Infinity), ArgError, argv.join(" "));
  }
});

test("flags: present or not, and unknown ones are refused", () => {
  assert.equal(hasFlag(["--check"], "check"), true);
  assert.equal(hasFlag(["--checks"], "check"), false);
  rejectUnknownFlags(["--check", "5"], ["check", "trial"]);
  assert.throws(() => rejectUnknownFlags(["--trail"], ["check", "trial"]), ArgError);
});
