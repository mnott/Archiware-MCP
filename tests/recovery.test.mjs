// Health decision for the external nightly recovery build (recoveryDir): health warned
// "dr kit 643 h old" while the nightly recovery build was 13 h old. Pure unit test.
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const m = await import(pathToFileURL(join(root, "dist/recovery.js")).href);

test("fresh build with RESULT: 0 is ok", () => {
  const d = m.recoveryDecision(13.4, "RESULT: 0");
  assert.equal(d.level, "ok");
  assert.match(d.reason, /built 13 h ago, check: RESULT: 0/);
});
test("old build warns", () => {
  const d = m.recoveryDecision(40, "RESULT: 0");
  assert.equal(d.level, "warn");
  assert.equal(d.reason, "recovery package is 40 h old (limit 36 h)");
});
test("FAILED result warns", () => assert.equal(m.recoveryDecision(5, "RESULT: 14 item(s) FAILED").level, "warn"));
test("missing files warn", () => {
  assert.equal(m.recoveryDecision(null, "RESULT: 0").level, "warn");
  assert.equal(m.recoveryDecision(5, null).level, "warn");
});
test("lastResultLine picks the last RESULT line", () => assert.equal(m.lastResultLine("x\nRESULT: 1\nfoo\nRESULT: 0\n"), "RESULT: 0"));
