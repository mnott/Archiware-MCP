// run_tasks_once dry run against a fake local nsdchat (no P5 involved): retention step present, park time 30 days.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("run_tasks_once dry run copies retention; park time is 30 days", async () => {
  const dir = mkdtempSync(join(tmpdir(), "awm-once-"));
  try {
    const fake = join(dir, "nsdchat");
    writeFileSync(fake, [
      "#!/bin/sh",
      'while [ "$1" != "-c" ] && [ $# -gt 0 ]; do shift; done; shift',
      'case "$1 $2 $3" in',
      '  "BackupPlan P1 describe") echo plan1;;',
      '  "BackupPlan P1 tasknames") echo T1;;',
      '  "BackupPlan P1 eventnames") echo E1;;',
      '  "BackupPlan P1 retention") echo 90;;',
      '  "CalendarEvent E1 pool") echo Pool1;;',
      '  "BackupTask T1 client") echo localhost;;',
      '  "BackupTask T1 dirlist") echo /data;;',
      '  *) echo "<empty>";;',
      "esac", ""].join("\n"));
    chmodSync(fake, 0o755);
    const { buildConfig } = await import(pathToFileURL(join(root, "dist/config.js")).href);
    const { runTasksOnce, ONCE_PARK_SECONDS } = await import(pathToFileURL(join(root, "dist/taskops.js")).href);
    assert.equal(ONCE_PARK_SECONDS, 30 * 24 * 3600);
    const cfg = buildConfig({ mode: "local", nsdchat: fake });
    const r = await runTasksOnce(cfg, "P1", ["T1"], undefined, "full", false);
    const steps = r.wouldRun.map(String);
    assert.ok(steps.some((s) => /retention/.test(s) && /\b90\b/.test(s)), `retention step missing: ${steps.join("\n")}`);
    assert.ok(steps.some((s) => /now \+ 30 days/.test(s)));
    assert.match(r.note, /30 days/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
