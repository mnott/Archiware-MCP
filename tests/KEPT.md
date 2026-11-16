# Kept tests

Tests that stay in the repository. Everything else is a one-time probe under `.pai-scratch/` (never committed).
Run with `npm test` (needs `mysqld` and `mysql` on PATH; the test starts a private throw-away server on a unix socket and skips when they are missing).

| File | Why it is kept | Evidence |
| --- | --- | --- |
| `tests/explore.test.mjs` | The as-of rule of `/explore` (P5 btime/dtime, tar packed_at/superseded, mac-pack deletions, newest wins across members, prefix mapping) is the core promise of the restore view; a wrong rule silently shows or hides files. It runs the real SQL of `web/src/explore.ts` on a fixture and starts its own private database (no helper file). | Three as-of dates, newest-wins across members, prefix mapping, deleted file hidden: all pass; run output in the worker report. |
