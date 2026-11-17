# Changelog

## Unreleased

**Safety fix: no tool ever opens a live P5 SQLite file again.** P5's databases are WAL-mode and P5 holds no POSIX locks on them, so any other SQLite connection — including `p5_config_backup`'s and `p5_dr_kit`'s `sqlite3 .backup` on the live file — checkpoints and deletes the `-wal`/`-shm` on close while P5 still has them open; from P5's next write every job-database write fails with "disk I/O error" until P5 restarts (observed 2026-11-16 from a single host `sqlite3` read of `<P5 home>/config/joblog/resources.db`). Both tools now copy each database with plain `cp` (db + `-wal`, never `-shm`) into a private temp dir, verify the copy with `PRAGMA integrity_check` (up to 3 attempts, reported per database in the manifest), and only then run `.backup` from the copy into the destination; nothing in the source directory is ever created, touched or deleted. See `docs/guides/p5-config-backup.md`.

**Important: single-path restores in 0.2.0 were wrong and are fixed.** In 0.2.0, `restore --at` / `restore --job` restored one path by selecting the whole backup volume (`RestoreSelection addfromvolume`), so a request for one file restored everything on the tape. This no longer happens. P5's CLI and REST cannot select one path of a backup version, so `restore --at` (and `restore_version` for a version on a tape in the library) now prints a full plan and the exact P5 GUI steps and starts no P5 job. Whole volumes are restored only by the explicit `restore_volume`. See `docs/restore.md`.

### Restore browser: performance at the top of a view
- `catalog_presence_rebuild --set` no longer hangs on big sets (17M entries ran 2.5 h and was killed): the deletion markers are materialised into the scratch table `dir_presence_del(dir_id, basename, dt)` before joining, instead of a derived table MariaDB merged and joined via `ix_entries_basename` alone — every live entry fanned out to all entries of the same basename in the whole set (`.DS_Store`, `index.js`, ...) before `dir_id` filtered. Semantics unchanged; both scratch tables are dropped at the end.
- Backup points of a P5 client no longer read the whole `p5_files` index: one `MAX(btime) ... btime < previous` seek per distinct btime on `ix_p5_files_bt` (max 300; a recursive CTE was planned as a full client scan). Was 48 s and a 500 on 55M rows.
- New table `dir_presence` (folder presence per directory, rolled up the parent chain in SQL) makes the folder check one indexed lookup instead of a subtree scan (over 300 s at a view root before). New `catalog_presence_rebuild [--client X | --set NAME | --all]` (MCP + CLI), run once for existing data; `index_sync --wait` and `catalog_import_macpack` rebuild automatically. Without rows the viewer falls back to the old scan. Approximation: a folder emptied and refilled later shows during the gap. See `docs/web-viewer.md`.

### Restore browser (web viewer)
- `/explore` is now a restore browser modelled on P5's "Restore > Browse": top bar, sidebar (Restore selection with count, every configured view), Search toggle, date dropdown (newest 20 backup points of the view, "more options ..." for any date-time), breadcrumb with back arrow, sortable table with sticky header and a "Where" badge (disk / tape / offline barcode), pager (200 per page, paged in SQL), multi-select, and the buttons Restore To, Add to restore selection, Details. See `docs/web-viewer.md`.
- New table `restore_selection` (created by `catalog_init` and `viewer_deploy`; `catalog_ro` gets INSERT, UPDATE, DELETE on it) and pages `/selection`, `/restore`, `/details`. Restore To builds a plan (source, tape barcodes, size) and shows the exact CLI commands with `--yes --plan <planId>`; the page itself never executes a restore.

### Explore view and mac-pack import
- New web page `/explore` and config `views` (viewer config): one restore view that looks like the P5 restore browser (breadcrumb, Name / Modification Date / Size, backup-date dropdown) over several sources: P5 backup index clients and tar sets, each member with a `prefix` that maps its paths into the view's tree. As-of rule: P5 `btime <= at` and `dtime` not ended at `at`; tars `packed_at <= at` and not superseded at `at`, mac-pack deletions honoured, the newest version wins across members; search within the view; location marker per file (on disk / tape in library / tape offline: barcode). See `docs/web-viewer.md`.
- New `catalog_import_macpack` (MCP + CLI, confirm-gated, `--all`) and config `macpackSets`: imports mac-pack SQLite catalogues (base/diff archives, superseded dates, deleted files) incrementally with a bulk path (sqlite3 export, staged multi-row INSERTs, one DML transaction; about 30k rows/s on a laptop, so 5M rows in a few minutes); without confirm it only reports what it would import. See `docs/d2d2t.md`.
- Schema: `tars.kind`, `tars.unit`, `tars.packed_at`, `tars.superseded`, `entries.dir_id`, `entries.deleted`, `dirs.parent_id`, indexes `ix_entries_dir`, `ix_tars_set_packed`, `ix_dirs_parent`, `ix_dirs_path`, `ix_p5_files_bt`. `catalog_init` (also run by `catalog_migrate` and `viewer_deploy`) adds them to an existing database and backfills the new columns; `index_sync` fills `dirs.parent_id`.

### Index
- `find_file` (CLI, MCP, web viewer) matches the name exactly by default (hash index, no scan; was a substring `LIKE '%x%'`, 55 s on 54M rows). Globs: `prefix*` uses the name index, a leading wildcard (`*x*` for substring) is a full scan and the result says so.
- `index_sync` runs the mariadb client with `--unbuffered`, so PROGRESS lines in the log carry their real time.
- Fix: `index_sync` phase "dirs" joined every version row of a directory to every version row of its parent, so renamed or moved directories multiplied the paths per level (33.8M paths for 3.69M directories, runs of more than 30 hours). Paths are now built from one row per directory eid (the newest version) in a temp table. After upgrading run `index_sync --client C --reset --yes`, then `--full`.
- `index_sync` runs detached on the host by default and returns the log path; `--status` follows it, `--wait` keeps the foreground run. `--reset` clears one client's copy.
- Fix: the root directory (eid = peid) made the recursive path query of phase "dirs" loop until the depth limit; it is excluded.
- Fix: `index_sync` read P5's live `files.db` with `immutable=1`, which fails ("database disk image is malformed") while P5 writes the index. Each phase now reads a private copy (`cp` of the db and its WAL, never the `-shm`; `quick_check`, up to 3 attempts, free space checked first); the source is never opened by SQLite.

### Fixes
- `run_tasks_once` / `run-once` still failed on a live P5 8.0.6 ("no event found", exit 100): P5's `startnow` only considers events inside a limited horizon, 5 years ahead fails, 30 days works. The event is now parked 30 days ahead, so run `run_tasks_once_cleanup` within 30 days or the temporary plan fires once by itself. The temporary plan also copies the source plan's retention (a new plan defaults to 28 days, which expired the saved index entries early).
- Restore preview for a P5 backup version: a single file is shown where P5 puts it with "Relocate to directory" (`<destination>/<name>`), the folder layout is marked unverified, the size from P5's index is marked approximate, and the GUI steps say to replace the folder P5 pre-fills (the original directory).
- `run_tasks_once` / `run-once` failed with exit 100 ("cli: could not schedule startnow for the plan"): the new event of the temporary plan had no frequency and firstrun 0. It now gets frequency `M 10 1 6` and a first run five years ahead (read back and verified) before `startnow`, so the plan also never fires by itself. nsdchat failures in this flow now include P5's `geterror` text. The dry-run step list shows the new calls.

### Backup
- New `p5_config_backup [--status] [--yes]` (MCP `p5_config_backup`): consistent copy of P5's configuration and all SQLite databases (found by file header, copied with `sqlite3 .backup`, `integrity_check` on each copy) plus a tar of the rest into `<backupDir>/p5-config/<stamp>/` with manifest and SHA256SUMS; flock, nice, ionice; P5 keeps running. Keeps the newest `p5ConfigBackupKeep` (default 7) verified copies, never touches `archiware-update-*`. `health`/`doctor` warn when the newest verified copy is older than 36 h. Guide: `docs/guides/p5-config-backup.md`.

- New `p5_dr_kit [--status] [--yes]` (MCP `p5_dr_kit`, docker mode only): disaster-recovery kit for the P5 server in `<backupDir>/p5-dr-kit` (config `drKitDir`): small config databases and key files, compose project, running image (only when its id changed), P5 program tree (only when the version changed), `kit-small.tar.gz` for a password manager or private repo; 7 generations, SHA256SUMS, VERIFIED; `health` warns when the newest verified kit is older than 36 h. Guide: `docs/guides/disaster-recovery.md`.

### Safety
- `tape_erase` now checks P5's volume list before loading: a tape whose barcode P5 still knows as a volume (or whose barcode is unknown) is refused with slot, barcode, volume id and pool, unless the new `--erase-known` (MCP `eraseKnown`) is given. The preview lists the targets that would be refused.

### Restore
- `restore --at "<start>" <path>`: no longer uses `addfromvolume`. Prints the plan (version, volumes, barcode, location, destination, bytes, free space, tree, conflicts, policy, planId) and the P5 GUI steps; `--yes --plan <id>` only creates the destination folder. The CLI prints every plan field. `--to` replaces the mandatory target. Lookups of one version fetch only that version's volumes (about 5 s instead of 45 s).
- New `restore_archive <path> [--index I]` (RestoreSelection `addentry` with the archive handle) and the explicit `restore_volume <volume>`; both preview, then run with `--yes --plan <id>` and return the P5 job id.
- Restore safety on every restore path (`restore`, `restore_archive`, `restore_volume`, `restore_version`, `catalog_restore`): default destination is a restore folder `<restoreRoot>/<YYYYMMDD-HHMMSS>/<original path>` (config `restoreRoot`, default `<packRoot>/restore`); the original location needs `--to original`, and P5 restores refuse it. The plan shows host, destination, source, bytes, free space, a tree preview and every existing destination file with size and mtime now vs restored. `--on-conflict refuse|rename|overwrite` (default refuse; rename writes `<name>.restored-YYYYMMDD`; not available for P5 restores). Config `syncRoots`: warning for destinations below a sync root, `--to original` there refused without `--force-sync`. The plan carries a `planId`; the execute call must pass `--plan <planId>` (MCP `planId`) and is refused with the new plan if destination or conflicts changed.
- The restore preview reads the catalogue copy of P5's backup index when it covers the chosen version, else P5's SQLite index; a folder shows its direct entries (first 50, totals from one aggregate query). No volume inventory is run for a preview.
- `catalog_restore` of a tar that is only on tape no longer restores the tar through a volume restore; it stops with the P5 GUI steps.

### File index and search (optional)
- `index_sync [--client C] [--full] [--detach] [--no-dtime]` copies P5's backup index into the catalogue database (tables `names`, `dirs`, `p5_dirs`, `p5_files`, `index_state`; set-based path rebuild, streamed batches, incremental, resumable, read-only on P5). `index_status` shows state, table sizes and detached runs with rows/s.
- `find_file <name|glob> [--client] [--since] [--under] [--limit]`: every version of every matching file with all places to fetch it from, cheapest first (disk tar, tape in library, tape offline). `restore_version <path> <versionKey>` restores one version from the cheapest place (or `--from <location id>`), confirm-gated.
- The web page uses the same search.

### Catalogue viewer (optional)
- `web/` is a self-contained compose project: the page (`catalog`), its own MariaDB 11.4 (`catalog-db`, users `catalog` read/write and `catalog_ro` SELECT plus the cache table) and a nightly dump service (`catalog-dump`, last 14 kept). New `viewer_deploy` (also offered by `archiware setup`; keeps existing secrets, creates the database users idempotently, `--subpath` prints a reverse-proxy example), `viewer_status`, `catalog_migrate` (`--source-tls verify|skip-verify|off`, `--force`); config keys `viewerHost`, `viewerDir`. `viewer_deploy` copies `web/` without the local owner and group.
- Web page: form login with a signed session cookie (`sessionSecret`), relative links for sub-path proxying, login form layout fixed.
- Slow P5 lookups (volume label, barcode, location, "which tape holds this tar") are cached in the catalogue table `p5_cache` by `catalog_search` and the web page; `cacheTtlMinutes` (default 60, 0 = off); an expired entry is served, marked stale, when P5 is unreachable. The SQL client in the catalogue container is detected (`mariadb` or `mysql`).
- Fix: the session cookie sets `Secure` only over HTTPS (direct TLS or `X-Forwarded-Proto: https`), so login sticks over plain http on a LAN too (was: dropped by the browser, back to the login page after every login).

### Documentation
- README shortened; new `docs/` (configuration, CLI reference, operations, restore, D2D2T, index and search, web viewer); `web/README.md` points to `docs/web-viewer.md`.

### Earlier unreleased changes
- `pack --detach` runs a whole pack as one self-contained runner on the P5 host (survives a disconnect, resumable per tar); `pack_status` (progress, rate, ETA, log tail) and `pack_stop` (after the current tar). New `web/`: read-only catalogue web page (search, sets, browse, tape side, restore command, link to the P5 web UI).
- New file catalogue for D2D2T packs (MySQL `archive_catalog` on the P5 host): `catalog_init`, `pack` (plan, then resumable tar writing with sha256, listing and per-tar transactional rows), `catalog_sets`, `catalog_search` (with tape location per tar), `catalog_restore` (from disk or via tape), `catalog_drop`; config keys `catalogMysqlContainer`, `catalogDbCnf`, `packRoot`, `packRootP5`, `packMBps`.

- Fixed `restore_options` / `restore`: versions now come from P5's per-client backup index (read-only, via sqlite3 on the host) instead of job roots, so a path's real versions with every volume copy are listed; `restore --at "<start>"` replaces `--job`. P5's nsdchat/REST cannot put a single backup entry into a restore selection (documented in the README).
- New `governance_report`, `governance_apply`, `schedule_check`, `ensure_done` (with `--rerun`, `--mail`), `notify_status`, `notify_set`, `notify_test`; `doctor`/`health` get a `mail` silence check; new config keys `operatorMail`, `mailSilenceDays`, `governanceMonths`, `disabledDays`, `p5ConfigDir`.
- Restart guard now also counts waiting jobs.

- New config keys `slotLayout` (pool -> slot range/list), `mailSlots`, `longTimeoutMs`, `lockWaitS`.
- New `library_layout`, `library_arrange`: slot layout per pool with ok/misplaced/foreign/empty status, and the minimal confirm-gated `mtx transfer` plan (refused while a drive is loaded or a job runs).
- New `tape_export` / `tape_import`: move a tape to and from the mail slot, confirm-gated, with a P5 inventory after.
- New `restore_options <path>`: every backed-up version of a path with job, plan, pool, volume, barcode and current tape location, plus a fetch list. `restore --job <job>` restores a chosen version into a separate directory and refuses when the tape is not in the library.
- New `offsite_status`: per pool volumes in library / mail slot / out, warning when nothing is out of the house.
- New `library_reconcile`: P5 locations vs mtx, `cleaningSlot` fix, enabled plan events whose pool has no appendable volume in the library.
- New persisted conversational sessions: `library_plan`, `library_step`, `library_status`, `library_abort` (human steps, per-step re-checks, `--simulate`).
- Transport: a separate "long" nsdchat mode (`longTimeoutMs`) for volume inventories, configurable lock wait (`lockWaitS`); README documents that one long call blocks the others by design.

- New `job_history` / `job-history`: past jobs with plan, task, status, completion, start, size, files and the protocol's source line; filters plan, status, since, limit. Walks job ids downward in batched calls (P5 lists only scheduled jobs).
- New `find_tasks` / `find-tasks <substring>`: plans and tasks whose directories contain the substring, with plan and task enabled flags.
- New `task_enable`, `task_disable`, `task_set_directories` / `task enable|disable|set-dirs`: confirm-gated, read back before/after.
- New `run_tasks_once` / `run-once` and `run_tasks_once_cleanup`: one-off backup of chosen tasks through a temporary plan.
- Every nsdchat call now runs under an exclusive `flock` on the P5 host and retries on P5's pipe-collision error, so concurrent sessions no longer break each other.
- `job_cancel`: see REST.md for what was found live.

## 0.2.0

- Three deployment modes, set with the config key `mode`: `docker` (P5 in a container on an ssh host, the previous behaviour), `ssh` (P5 installed natively on an ssh host) and `local` (P5 on the machine running the tool). All tools work in each mode; `container_*` tools report "not applicable" outside docker mode.
- New `archiware setup`: checks prerequisites, detects the tape changer, writes the config, creates the REST password file (mode 600, hidden prompt, never argv), registers the MCP server with Claude Code. Idempotent; usable non-interactively through flags.
- New `archiware doctor`: configuration and connectivity report with a fix hint per line, non-zero exit on fail. `health` keeps working.
- New `archiware update [--check]` and `archiware version`. Distribution is the GitHub Release tarball only (no npm registry); `package.json` is `private`.
- Claude Code setup skill (`skills/setup`) and plugin manifest.
- No site-specific defaults any more: host, container, container IP, compose dir and backup dir are required keys that setup fills in.
- Tests are no longer shipped in the repository.
- README rewritten; LICENSE added; not affiliated with Archiware GmbH.

## 0.1.0

- Initial version: MCP server and CLI for Archiware P5 over ssh + docker exec: REST-first status, jobs, plans, volumes, restore, tape operations, container backup/update.
