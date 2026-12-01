// Pure timeout resolution for p5_config_backup: the run must survive a 6-9 h
// nice/ionice copy of multi-GB index databases, so the default is 16 h (below
// the daily cron interval; flock -n already prevents overlap). A wrong default
// silently kills runs mid-copy and leaves the copy unmarked. Pure unit test, no P5.
import test from "node:test";
import assert from "node:assert/strict";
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
