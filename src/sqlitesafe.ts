/**
 * The one rule for reading P5's SQLite files from outside P5: never open a live
 * database with any SQLite library or CLI.
 *
 * Why (observed 2026-11-09 and 2026-11-16 on the live server): P5's databases
 * (config/customerconfig/resources.db, config/joblog/resources.db,
 * config/ltokey/ltokey.db, index/backup/bsx_<client>/files.db, ...) are in WAL
 * mode and the P5 process holds NO POSIX/OFD/flock locks on them or on their
 * -shm files (/proc/locks has no entry for those inodes). Any other SQLite
 * connection — host sqlite3, even `sqlite3 -readonly`, and even one that only
 * reads — therefore believes it is the only connection: on close it checkpoints
 * and DELETES the -wal and -shm files while P5 still has them open. P5 keeps
 * writing to the deleted -wal; from its next write every job-DB write fails
 * with "disk I/O error" (no new jobs, scheduled jobs "Job not activated") until
 * P5 is restarted. `immutable=1` avoids that but promises SQLite the file never
 * changes: under concurrent writes the read is torn ("database disk image is
 * malformed"), so it is not a reading method either.
 *
 * The rule: touch the live files with plain cp only (a read-only open(2), no
 * SQLite code): the db and its -wal (never the -shm) into a private temp dir,
 * then do every SQLite operation on the COPY. cp is not atomic against P5's
 * writes/checkpoints, so the copy is checked and re-taken (up to 3 attempts,
 * short pause) until it passes; a copy that passes is a consistent state
 * (db + WAL frames up to the last valid commit). Nothing in the source
 * directory is ever created, touched or deleted.
 *
 * SH_SNAPSHOT is the bash function p5_config_backup and p5_dr_kit use;
 * index_sync has its own equivalent (SNAPSHOT_SH in indexsync.ts, verified with
 * PRAGMA quick_check). Single-row reads that must not copy a multi-GB index
 * (p5db.sqliteQuery) open the live file with immutable=1: no locks, -wal
 * ignored, so it cannot delete P5's -wal/-shm either — but it can read torn
 * while P5 writes; anything beyond that goes through a copy.
 */

/** The snapshot function as lines (joined when embedded in a shell script). Args: $1 = absolute path of the live database, $2 = its private snapshot dir (removed and recreated per attempt). Sets SNAP to the copy; echoes `SNAP ok attempt=N` / `SNAP attempt N/3 ...` / `SNAP CORRUPT ...` / `SNAP FAIL ...`. Returns 0 ok, 2 no space / cp failed, 1 still inconsistent after all attempts (a race with P5 writes: the copy changed between attempts), 3 stable source corruption: every attempt produced byte-identical copies and there is no -wal, so the damage is in the source file itself, not a race — the caller may keep a raw copy instead of failing. TMPD must exist; SQLITE is the sqlite3 command (default sqlite3). Never creates, touches or deletes anything in the source directory. */
const SNAPSHOT_LINES = [
  "snap_copy() {",
  '  local src="$1" snapdir="$2" attempts="${SNAP_ATTEMPTS:-3}" pause="${SNAP_PAUSE:-2}" a out need have',
  '  SNAP="" SNAP_ATTEMPT_USED=""',
  '  need=$(( ( $([ -f "$src" ] && wc -c < "$src" || echo 0) + $([ -f "$src-wal" ] && wc -c < "$src-wal" || echo 0) ) / 1024 * 115 / 100 + 65536 ))',
  "  have=$(df -Pk \"$TMPD\" | awk 'NR==2{print $4}')",
  '  if [ "$have" -lt "$need" ]; then echo "SNAP FAIL not enough free space in $TMPD: need ${need}K, have ${have}K (source untouched)"; return 2; fi',
  "  a=1; first_sha=\"\"",
  "  while :; do",
  '    rm -rf "${snapdir:?}"',
  '    mkdir -p "$snapdir" || { echo "SNAP FAIL cannot create $snapdir"; return 2; }',
  '    cp "$src" "$snapdir/db" || { echo "SNAP FAIL cp of $src (read failed, not corruption; source untouched)"; return 2; }',
  '    if [ -f "$src-wal" ]; then cp "$src-wal" "$snapdir/db-wal" || { echo "SNAP FAIL cp of $src-wal (read failed, not corruption; source untouched)"; return 2; }; fi',
  "    out=$(${SQLITE:-sqlite3} \"$snapdir/db\" 'PRAGMA integrity_check;' 2>&1 | head -n 1)",
  '    if [ "$out" = "ok" ]; then SNAP="$snapdir/db"; SNAP_ATTEMPT_USED=$a; echo "SNAP ok attempt=$a ($src)"; return 0; fi',
  '    sha=$(sha256sum "$snapdir/db" | cut -d" " -f1)',
  '    [ -z "$first_sha" ] && first_sha="$sha"',
  '    echo "SNAP attempt $a/$attempts not clean ($out): the copy raced with P5 writes, retrying ($src)"',
  '    if [ "$a" -ge "$attempts" ]; then',
  '      if [ "$sha" = "$first_sha" ] && [ ! -f "$src-wal" ]; then',
  '        SNAP="$snapdir/db"; SNAP_ATTEMPT_USED=$a; echo "SNAP CORRUPT $src: identical bytes on every attempt and no -wal, so the source file itself is damaged (not a race)"; return 3;',
  '      fi',
  '      echo "SNAP FAIL $src: copy still inconsistent after $attempts attempts (P5 wrote during every copy; if it persists with P5 idle, real corruption)"; return 1;',
  '    fi',
  '    a=$((a+1)); sleep "$pause"',
  "  done",
  "}",
];

export const SH_SNAPSHOT = SNAPSHOT_LINES.join("\n");

/** The per-database loop body of a backup script: iterates $D/dblist.txt, writes `rel\tbytes\tintegrity\tattempts` to $D/dbs.tsv. Needs SRC, D, DBDEST (the destination folder for the database copies), TMPD (a private temp dir) and snap_copy defined; sets BAD=1 when a destination copy fails integrity_check. Only the copies are ever opened by sqlite3; the sources are read by cp alone. Integrity column: "ok", or "source-corrupt" when the source itself is damaged (a raw copy is kept and the database is appended to $D/corrupt.txt; BAD is left unset so the run still VERIFIES). */
export const SH_DB_BACKUP_LOOP = [
  ': > "$D/dbs.tsv"; : > "$D/corrupt.txt"; BAD=0',
  'while IFS= read -r rel; do',
  '  attempts=""',
  '  mkdir -p "$DBDEST/$(dirname "$rel")"',
  '  snap_copy "$SRC/$rel" "$TMPD/$(printf "%s" "$rel" | tr / _)"; sc=$?',
  '  if [ "$sc" = 3 ]; then',
  '    cp "$SNAP" "$DBDEST/$rel" || fail "raw copy of damaged $rel"',
  '    r="source-corrupt"',
  '    echo "$rel" >> "$D/corrupt.txt"',
  '    echo "WARNING: $rel is damaged at the source; raw copy kept, not repaired" >&2',
  '  elif [ "$sc" = 0 ]; then',
  '    attempts=$SNAP_ATTEMPT_USED',
  '    sqlite3 "$SNAP" ".backup \\"$DBDEST/$rel\\"" || fail "backup of the copy of $rel"',
  '    r=$(sqlite3 "$DBDEST/$rel" "PRAGMA integrity_check;" | head -n 1)',
  '    [ "$r" = "ok" ] || BAD=1',
  '  else',
  '    fail "copy of $rel (see the SNAP lines; the source was only read, never opened by SQLite)"',
  '  fi',
  '  printf "%s\\t%s\\t%s\\t%s\\n" "$rel" "$(wc -c < "$DBDEST/$rel" | tr -d " ")" "$r" "${attempts:-$SNAP_ATTEMPT_USED}" >> "$D/dbs.tsv"',
  'done < "$D/dblist.txt"',
].join("\n");
