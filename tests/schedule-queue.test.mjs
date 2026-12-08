// schedule_check: forecast run without a scheduled P5 job must warn (2026-12-08 Daily 03:00 never started).
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { parseQueue, queueCheck } = await import(pathToFileURL(join(root, "dist/govops.js")).href);
const at = (s) => new Date(s * 1000);
const plans = [
  { id: "10024", tasks: [{ id: "10124" }] },
  { id: "10030", tasks: [{ id: "10130" }] },
];
const run = (plan, planId, s) => ({ plan, planId, event: "Nightly", start: at(s) });
const queue = parseQueue("16666 10124 1799011800;16667 10999 1799200000;noise");

test("parseQueue reads job lines only", () => {
  assert.equal(queue.length, 2);
  assert.deepEqual(queue[0], { job: "16666", task: "10124", runAt: 1799011800 });
});
test("one plan queued, one missing -> exactly one warning", () => {
  const r = queueCheck([run("Daily", "10024", 1799011800 + 60), run("Weekly", "10030", 1799011800)], plans, queue);
  assert.deepEqual(r.queued, [true, false]);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^Weekly: run .* not in P5's queue/);
});
test("later runs of an event are not warned about when only the next is queued", () => {
  const d = 86400;
  const r = queueCheck([run("Daily", "10024", 1799011800), run("Daily", "10024", 1799011800 + d), run("Daily", "10024", 1799011800 + 2 * d)], plans, queue);
  assert.deepEqual(r.queued, [true, null, null]);
  assert.equal(r.warnings.length, 0);
});
test("first run not queued -> one warning", () => {
  const d = 86400;
  const r = queueCheck([run("Weekly", "10030", 1799300000), run("Weekly", "10030", 1799300000 + d)], plans, queue);
  assert.deepEqual(r.queued, [false, null]);
  assert.equal(r.warnings.length, 1);
});
