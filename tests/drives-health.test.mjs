// health "drives": a known jukebox whose changer does not answer mtx must fail. Pure unit test.
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { drivesDecision } = await import(pathToFileURL(join(root, "dist/restops.js")).href);
const none = { drives: 0, slots: 0, driveStates: [] };
const ok = { drives: 2, slots: 24, driveStates: [{ full: true }, { full: false }] };

test("jukebox but no mtx -> fail", () => {
  const r = drivesDecision(3, 1, none);
  assert.equal(r.level, "fail");
  assert.match(r.reason, /3 devices, 1 jukebox, library changer does not answer \(mtx\): check power\/SAS link/);
});
test("jukebox and mtx ok -> ok", () => {
  const r = drivesDecision(3, 1, ok);
  assert.equal(r.level, "ok");
  assert.match(r.reason, /library 2 drives\/24 slots, loaded: 1/);
});
test("no jukebox, no mtx -> unchanged no-jukebox verdict, not the mtx failure", () => {
  const r = drivesDecision(0, 0, none);
  assert.equal(r.reason, "no jukebox known to P5");
});
