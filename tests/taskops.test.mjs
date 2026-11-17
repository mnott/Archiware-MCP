// run_tasks_once / run_tasks_once_cleanup against a fake local nsdchat + curl (no P5 involved):
// retention step present, park time 30 days; cleanup stops scheduled jobs, refuses running/pending.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, mkdirSync } from "node:fs";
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

// --- run_tasks_once_cleanup ------------------------------------------------------------------

const NSDCHAT_CLEANUP = () => [
  "#!/bin/sh",
  // the batch runs the fake quoted: "'<fake>' '-c' <args...>"; sh strips the quotes, then drop the fake path and -c
  'while [ "$1" != "-c" ] && [ $# -gt 0 ]; do shift; done; shift',
  `echo "CALL $*" >> "$AW_LOG"`,
  // dash does not match a two-word pattern against "$1 $2 $3": route the two-word calls on "$*" first.
  // ${VAR-} (not :-) so an empty job list prints nothing instead of "<empty>".
  // Live P5: `Job pending` lists every job in the job database — the same ids as `Job names`,
  // scheduled ones included; `Job running` only the running ones. Only `Job <id> status` separates them.
  'case "$*" in',
  '  "Job running") echo "${AW_RUNNING-}"; exit 0;;',
  '  "Job pending") echo "${AW_ALL-}"; exit 0;;',
  "esac",
  // dash matches a three-word pattern against "$1 $2" only when the string has exactly two words, so route all three-word calls on "$*" too.
  // P5 prints the client in single quotes; \047 is bash's octal escape (dash's printf does not expand it).
  'case "$*" in',
  '  "BackupPlan 9 describe") echo mcp-once-X;;',
  '  "Job 13865 describe") bash -c "printf \'mcp-once-X - \\047c1\\047\\n\'";;',
  '  "Job 13869 describe") bash -c "printf \'mcp-once-X - \\047c1\\047\\n\'";;',
  '  "Job 13878 describe") bash -c "printf \'mcp-once-X - \\047c1\\047\\n\'";;',
  // a scheduled job of ANOTHER plan (describe does not start with "mcp-once-X - ")
  '  "Job 13900 describe") bash -c "printf \'plan2 - \\047c1\\047\\n\'"; echo scheduled;;',
  // after `stop` the job is gone from REST (404) and nsdchat answers cancelled/exception (as on a live P5)
  '  "Job 13865 status") if [ -f "$AW_DIR/job13865" ]; then echo scheduled; else echo cancelled; fi;;',
  '  "Job 13865 completion") if [ ! -f "$AW_DIR/job13865" ]; then echo exception; fi;;',
  '  "Job 13869 status") echo running;;',
  '  "Job 13878 status") echo pending;;',
  '  "Job * stop") echo stopped;;',
  '  "BackupPlan 9 delete") echo deleted;;',
  '  *) echo "<empty>";;',
  "esac", ""].join("\n");

/** Fake curl for REST: GET answers scheduled, DELETE marks the job gone (then 404). */
const FAKE_CURL = [
  "#!/bin/sh",
  // log the method + URL only (the -w format string contains raw control bytes that would break a match on "DELETE /rest/...")
  'prev=""; for a in "$@"; do [ "$prev" = "-X" ] && method="$a"; prev="$a"; case "$a" in http*) url="$a";; esac; done',
  'echo "curl $method $url" >> "$AW_LOG"',
  'url=""; method=""',
  'while [ $# -gt 0 ]; do case "$1" in -X) method="$2"; shift 2;; *) url="$1"; shift;; esac; done',
  'case "$url" in',
  '  */general/jobs/13865)',
  '    if [ "$method" = "DELETE" ]; then rm -f "$AW_DIR/job13865"; printf "\\n\\036204"; exit 0; fi',
  '    if [ -f "$AW_DIR/job13865" ]; then echo \'{"status":"scheduled"}\'; else echo \'{"error":"gone"}\'; fi',
  '    printf "\\n\\036200"; exit 0;;',
  "esac",
  'printf "\\n\\036404"; exit 0',
  "",
].join("\n");

/** cfg against the fake nsdchat/curl; job13865 exists until DELETE. AW_ALL feeds `Job pending` (every job in the db), AW_RUNNING `Job running`. */
async function cleanupHarness(dir) {
  writeFileSync(join(dir, "nsdchat"), NSDCHAT_CLEANUP());
  chmodSync(join(dir, "nsdchat"), 0o755);
  writeFileSync(join(dir, "curl"), FAKE_CURL);
  chmodSync(join(dir, "curl"), 0o755);
  writeFileSync(join(dir, "pw"), "secret");
  writeFileSync(join(dir, "job13865"), "");
  process.env.AW_DIR = dir;
  process.env.AW_LOG = join(dir, "log");
  // the REST client runs `curl` through sh -c: put a shim first on PATH that execs the fake
  const shimDir = join(dir, "bin");
  mkdirSync(shimDir);
  writeFileSync(join(shimDir, "curl"), '#!/bin/sh\nexec "$AW_DIR/curl" "$@"\n');
  chmodSync(join(shimDir, "curl"), 0o755);
  process.env.PATH = `${shimDir}:${process.env.PATH}`;
  const { buildConfig } = await import(pathToFileURL(join(root, "dist/config.js")).href);
  const { runTasksOnceCleanup } = await import(pathToFileURL(join(root, "dist/taskops.js")).href);
  return { cfg: buildConfig({ mode: "local", nsdchat: join(dir, "nsdchat"), curl: join(dir, "curl"), restPasswordFile: join(dir, "pw") }), runTasksOnceCleanup };
}

test("run_tasks_once_cleanup stops scheduled jobs of the temp plan, then deletes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "awm-clean-"));
  try {
    const { cfg, runTasksOnceCleanup } = await cleanupHarness(dir);
    // live-like: `Job pending` also lists the scheduled job; nothing runs
    process.env.AW_RUNNING = "";
    process.env.AW_ALL = "13865";
    // dry run: lists the scheduled job(s) that WOULD be stopped, nothing executed
    const dry = await runTasksOnceCleanup(cfg, "9", false);
    assert.equal(dry.confirmationRequired, true);
    assert.match(dry.note, /13865/);
    assert.match(dry.note, /WOULD be stopped/);
    // confirm: job 13865 is canceled (REST DELETE -> nsdchat stop fallback), plan deleted
    const r = await runTasksOnceCleanup(cfg, "9", true);
    assert.deepEqual(r.stoppedScheduled, ["13865"]);
    const calls = readFileSync(join(dir, "log"), "utf8");
    // REST DELETE succeeded, so no nsdchat `stop` fallback was needed (job gone: status cancelled)
    assert.match(calls, /curl DELETE .*\/rest\/v1\/general\/jobs\/13865/);
    assert.doesNotMatch(calls, /Job 13865 stop/);
    assert.match(calls, /BackupPlan 9 delete/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("run_tasks_once_cleanup still refuses while a running job of the plan exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "awm-clean-"));
  try {
    const { cfg, runTasksOnceCleanup } = await cleanupHarness(dir);
    // scheduled + running + pending jobs of the plan, all listed by `Job pending` (as on a live P5)
    process.env.AW_RUNNING = "13869";
    process.env.AW_ALL = "13865 13869 13878";
    // running/pending still block, same message as before; the scheduled job is NOT stopped
    await assert.rejects(() => runTasksOnceCleanup(cfg, "9", true), (e) => {
      assert.equal(e.message, "plan 9 still has active job(s): 13869, 13878");
      return true;
    });
    const calls = readFileSync(join(dir, "log"), "utf8");
    assert.doesNotMatch(calls, /Job 13865 stop/);
    assert.doesNotMatch(calls, /BackupPlan 9 delete/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("run_tasks_once_cleanup ignores a scheduled job of another plan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "awm-clean-"));
  try {
    const { cfg, runTasksOnceCleanup } = await cleanupHarness(dir);
    // 13900 is scheduled but belongs to plan2 (describe "plan2 - 'c1'"): not stopped, not blocking
    process.env.AW_RUNNING = "";
    process.env.AW_ALL = "13865 13900";
    const dry = await runTasksOnceCleanup(cfg, "9", false);
    assert.match(dry.note, /13865/);
    assert.doesNotMatch(dry.note, /13900/);
    const r = await runTasksOnceCleanup(cfg, "9", true);
    assert.deepEqual(r.stoppedScheduled, ["13865"]);
    const calls = readFileSync(join(dir, "log"), "utf8");
    assert.doesNotMatch(calls, /Job 13900 status/);
    assert.doesNotMatch(calls, /Job 13900 stop/);
    assert.match(calls, /BackupPlan 9 delete/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
