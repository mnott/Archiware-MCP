// health "cleaning": drives fenced on purpose (retired) must not warn. Pure unit test.
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { cleaningDecision } = await import(pathToFileURL(join(root, "dist/restops.js")).href);

test("none flagged -> ok", () => {
  assert.deepEqual(cleaningDecision([], ["sg7"]), { level: "ok", reason: "no drive flagged for cleaning" });
});
test("only retired flagged -> ok", () => {
  const r = cleaningDecision(["sg7"], ["sg7"]);
  assert.equal(r.level, "ok");
  assert.equal(r.reason, "no drive flagged for cleaning (retired: sg7)");
});
test("retired + other flagged -> warn on other only", () => {
  const r = cleaningDecision(["sg7", "sg3"], ["sg7"]);
  assert.equal(r.level, "warn");
  assert.equal(r.reason, "cleaning flag set on sg3");
});
test("other flagged, none retired -> warn", () => {
  const r = cleaningDecision(["sg3"], []);
  assert.equal(r.level, "warn");
  assert.equal(r.reason, "cleaning flag set on sg3");
});
