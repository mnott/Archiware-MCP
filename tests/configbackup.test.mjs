// Pure timeout resolution for p5_config_backup: the run must survive a 6-9 h
// nice/ionice copy of multi-GB index databases, so the default is 16 h (below
// the daily cron interval; flock -n already prevents overlap). A wrong default
// silently kills runs mid-copy and leaves the copy unmarked. Pure unit test, no P5.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mod = await import(pathToFileURL(join(root, "dist/configbackup.js")).href);

test("configBackupTimeoutMs defaults to 16 h", () => {
  assert.equal(mod.configBackupTimeoutMs({}), 16 * 3600_000);
  assert.equal(mod.configBackupTimeoutMs({ configBackupTimeoutHours: undefined }), 16 * 3600_000);
});

test("configBackupTimeoutMs honours configBackupTimeoutHours", () => {
  assert.equal(mod.configBackupTimeoutMs({ configBackupTimeoutHours: 24 }), 24 * 3600_000);
  assert.equal(mod.configBackupTimeoutMs({ configBackupTimeoutHours: 1 }), 3600_000);
});

// A database damaged at the source (an old job-log shard) is not a race with P5:
// every cp attempt yields byte-identical bytes and there is no -wal. Before this
// fix snap_copy returned 1 after 3 attempts and the whole nightly backup FAILED
// forever (server log 20261201-170001/20261202-170002). Now it returns 3, the
// loop keeps a raw copy marked "source-corrupt", and the run still VERIFIED with
// a loud stderr warning. Also covers the noise fix: `wc -c < "$src-wal"` printed
// "cannot open" for every database without a -wal because the redirection fails
// before 2>/dev/null applies. End-to-end against a temp SRC/ROOT; skipped when
// sqlite3 or bash is missing (the generated script runs under bash).
test("backup keeps a raw copy of a source-damaged database and still verifies", () => {
  let has = () => true;
  try {
    execFileSync("/usr/bin/env", ["sh", "-c", "command -v sqlite3 >/dev/null && command -v bash >/dev/null && command -v sha256sum >/dev/null"]);
  } catch {
    has = () => false;
  }
  if (!has()) return;

  const tmp = execFileSync("/usr/bin/env", ["mktemp", "-d"]).toString().trim();
  const SRC = join(tmp, "src");
  const ROOT = join(tmp, "root");
  execFileSync("/usr/bin/env", ["mkdir", "-p", SRC]);

  // good database: a table with rows, integrity_check ok
  execFileSync("sqlite3", [join(SRC, "good.db"), "CREATE TABLE t(a INTEGER PRIMARY KEY, b TEXT); INSERT INTO t VALUES (1,'x'),(2,'y'),(3,'z');"]);
  assert.equal(execFileSync("sqlite3", [join(SRC, "good.db"), "PRAGMA integrity_check;"]).toString().trim(), "ok");

  // damaged database: same shape, then overwrite bytes 4096..8191 with zeros
  execFileSync("sqlite3", [join(SRC, "corrupt.db"), "CREATE TABLE t(a INTEGER PRIMARY KEY, b TEXT); INSERT INTO t VALUES (1,'x'),(2,'y'),(3,'z');"]);
  execFileSync("dd", ["if=/dev/zero", "of=" + join(SRC, "corrupt.db"), "bs=1024", "count=8", "seek=4", "conv=notrunc"], { stdio: "ignore" });
  // sqlite3 exits non-zero on a malformed image; the output is still what we assert on
  const ic = spawnSync("sqlite3", [join(SRC, "corrupt.db"), "PRAGMA integrity_check;"], { encoding: "utf8" }).stdout.trim();
  assert.notEqual(ic.split("\n")[0], "ok", `fixture must be damaged at the source (got ${ic})`);

  const script = mod.backupScript({ src: SRC, root: ROOT, stamp: "20991231-235959", keep: 2, version: "test" });
  // SNAP_PAUSE=0: no sleep between attempts; run under bash (the generated
  // script is POSIX sh but this machine's /bin/sh lacks flock/ionice — irrelevant here).
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, SNAP_PAUSE: "0" } });
  assert.equal(r.status, 0, `backup must succeed despite the damaged source; stderr:\n${r.stderr}`);

  const D = join(ROOT, "20991231-235959");
  assert.ok(existsSync(join(D, "VERIFIED")), "VERIFIED marker missing");
  assert.ok(!existsSync(join(D, "FAILED")), "copy must not be marked FAILED");

  const corrupt = readFileSync(join(D, "corrupt.txt"), "utf8").trim().split("\n");
  assert.deepEqual(corrupt, ["corrupt.db"], "corrupt.txt must list exactly the damaged database");

  const tsv = readFileSync(join(D, "dbs.tsv"), "utf8").trim().split("\n").map((l) => l.split("\t"));
  const row = (p) => tsv.find((c) => c[0] === p);
  assert.ok(row, "corrupt.db missing from dbs.tsv");
  assert.equal(row("corrupt.db")[2], "source-corrupt");
  assert.equal(row("good.db")[2], "ok");

  // the raw copy of the damaged db must be byte-identical to the source (kept, not repaired)
  const srcHash = execFileSync("sha256sum", [join(SRC, "corrupt.db")]).toString().split(" ")[0];
  const dstHash = execFileSync("sha256sum", [join(D, "db", "corrupt.db")]).toString().split(" ")[0];
  assert.equal(dstHash, srcHash);

  // the good copy must be a valid database (folded via .backup)
  assert.equal(execFileSync("sqlite3", [join(D, "db", "good.db"), "PRAGMA integrity_check;"]).toString().trim(), "ok");

  assert.match(r.stderr, /damaged at the source/, "stderr must warn about the damaged source");
  assert.doesNotMatch(r.stderr, /cannot open/, "the wc noise must be gone");
  assert.ok(!existsSync(join(D, "tmp")), "TMPD must be removed");

  // SHA256SUMS covers corrupt.txt and verifies
  const sums = readFileSync(join(D, "SHA256SUMS"), "utf8");
  assert.match(sums, /corrupt\.txt/, "corrupt.txt must be part of SHA256SUMS");
  execFileSync("sha256sum", ["-c", "--quiet", "SHA256SUMS"], { cwd: D });

  rmSync(tmp, { recursive: true, force: true });
});
