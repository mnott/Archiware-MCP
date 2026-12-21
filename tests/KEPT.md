# Kept tests

Tests that stay in the repository. Everything else is a one-time probe under `.pai-scratch/` (never committed).
Run with `npm test` (needs `mysqld` and `mysql` on PATH; the test starts a private throw-away server on a unix socket and skips when they are missing).

| File | Class | Evidence |
| --- | --- | --- |
| tests/explore.test.mjs | c | The as-of rule of `/explore` (P5 btime/dtime, tar packed_at/superseded, mac-pack deletions, newest wins across members, prefix mapping) is the core promise of the restore view; a wrong rule silently shows or hides files. It runs the real SQL of `web/src/explore.ts` on a fixture and starts its own private database (no helper file). Three as-of dates, newest-wins across members, prefix mapping, deleted file hidden: run output in the worker report. |
| tests/taskops.test.mjs | c | `run_tasks_once` only works on a live P5 when the temporary plan's event lies inside P5's startnow horizon (30 days; 5 years failed) and the plan keeps the source retention (default 28 days would expire index entries). Dry run against a fake local nsdchat asserts the retention step and the 30-day park: run output in the worker report. |
| tests/tapelabel.test.mjs | c | tape_label's protocol parser (source /mnt strip, full/incremental, volume membership by label/barcode, totalkbytes/totalfiles, client time) decides which jobs belong to a tape and what is on it; a wrong match silently prints a wrong box label. Fixture is the real protocol of job 13688; pure unit test, no P5. |
| tests/configbackup.test.mjs | c | configBackupTimeoutMs decides how long a p5_config_backup run survives (default 16 h, below the daily cron); a wrong default silently kills runs mid-copy and leaves copies unmarked. Pure unit test of the resolver against {} and an explicit N. |
| tests/restorepick.test.mjs | a | restore_version picked the wrong tar version |
| tests/recovery.test.mjs | a | health warned dr kit 643 h old while nightly recovery build at /data-backup/recovery was 13 h old |
| tests/drives-health.test.mjs | a | health said drives ok, mtx unavailable while kernel had dropped changer and both drives |
| tests/cleaning-health.test.mjs | a | health 2026-12-07: WARN cleaning flag set on sg7 although sg7 (broken LTO-6) is fenced on purpose |
| tests/schedule-queue.test.mjs | a | 2026-12-08: after disable/enable of plan 10024, P5 had no scheduled jobs for Daily tasks 10079-10106; schedule_check still listed Daily 03:00; the run never started |
| tests/marks.test.mjs | c | The restore browser must show ALL places a file or folder can be restored from (the old marker said "disk" for tars that are also on tape, so the operator concluded "not on tape"). `web/src/mark.ts` is pure: disk+tape / disk only / tape only / offline only / "?" beyond the cap, folder aggregates incl. a partly disk-only child and the folder restore hint — asserted with fake volumes; `childTarsSql` (the distinct tars per child folder, one query per page) runs on a fixture against a private database: run output in the worker report. |
