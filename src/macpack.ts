/**
 * Import of mac-pack catalogues into the file catalogue (`catalog_import_macpack`).
 *
 * mac-pack keeps per instance a SQLite catalogue <OUT>/catalog/mac-pack.sqlite:
 *   files(path, size, mtime epoch, unit, archive, kind, packed_at)
 *   archives(archive PK, unit, kind base|diff, bytes, files, sha256, created, superseded)
 * Deletions are not in the sqlite: a diff with deleted files has a sidecar
 * <OUT>/<archive without .tar.zst>.deleted.txt.gz (one relative path per line, gzip). A rebase marks the old
 * base superseded and removes the old diffs' rows from the sqlite (and their tar files from OUT).
 *
 * Host-script / bulk-path design (a real catalogue is 7 GB / millions of rows). One bash script
 * (IMPORT_SCRIPT) runs on the P5 host per set and never moves rows through this client:
 * - MYSQLC: the script takes its database client from the caller as a shell command string that is eval'd
 *   with $SQLFILE set (it must run that file). Production: `docker cp` the file into the catalogue container and
 *   `mysql -e "source <file>"` with the credentials file only redirected into the client (exactly like pack's
 *   TAR_SCRIPT, never read or printed); a test passes `mysql --no-defaults -S <socket> ... < "$SQLFILE"`.
 * - EXPORT: `sqlite3` streams the files of the NEW archives only (IN list of names). The SQL string quoting
 *   (backslash, quote, tab, newline, CR) is done inside sqlite with replace(), so one path can never break the
 *   line stream and MySQL's default backslash escapes read it back; iconv -c drops invalid UTF-8. awk only
 *   batches the lines into multi-row INSERTs (5000 rows per statement) into the keyless staging table
 *   mp_stage_<set> (session unique_checks=0 foreign_key_checks=0). Sidecar deletions of the new diffs are read
 *   with gunzip and become deleted=1 rows (size 0, mtime NULL) the same way. The archives table (all
 *   archives, small) goes to mp_stage_<set>_a.
 * - PREPARE (outside the transaction, staging only): basename, directory path and directory hash of every
 *   staged row; a recursive CTE over the distinct directories yields every directory plus all ancestors.
 * - APPLY is ONE transaction of DML only (no DDL, which would commit implicitly): set row, tars of the new
 *   archives, dirs (INSERT IGNORE by hash) with parent_id, entries with dir_id, `superseded` synced from the
 *   source, derived supersession. A crash rolls everything back, so tars never exist without entries; the next
 *   run redoes it. The staging tables are dropped first (stale ones of a crashed run) and at the end.
 * - Derived supersession, applied after every import: (b) a tar that is no longer in the source catalogue gets
 *   the packed_at of the next base of its unit, else NOW(); (a) a diff is superseded at the packed_at of the next
 *   archive (any kind) of its set+unit (cumulative diffs: only the newest one counts). Only where superseded IS NULL.
 */

import type { ArchiwareConfig, MacPackSet } from "./config.js";
import { CATALOG_DB, catalogInit, catalogPresenceRebuild, q, runRemote, runScript, sql, type Progress } from "./catalog.js";
import { parentPathSql, pathHashSql } from "./indexschema.js";
import { P5Error, shellQuote } from "./transport.js";

const noProgress: Progress = () => undefined;

/** archive names go into a sqlite IN list on the host: only plain path characters */
const SET_RE = /^[A-Za-z0-9._-]+$/;
const ARCHIVE_RE = /^[A-Za-z0-9._/+@=,:-]+$/;
/** rows per multi-row INSERT of the staging load */
const BATCH_ROWS = 5000;

/** staging table names of one set (real tables, dropped by the import). Dots in a set name become underscores. */
export const stageTables = (set: string) => {
  const p = set.replaceAll(".", "_").replaceAll("-", "_");
  return { files: `mp_stage_${p}`, archives: `mp_stage_${p}_a` };
};

/** sqlite expression: SQL string literal of column/expression x (backslash, quote, tab, newline, CR escaped). */
const sqQ = (x: string): string =>
  `char(39)||replace(replace(replace(replace(replace(${x},char(92),char(92,92)),char(39),char(39,39)),char(9),char(92)||'t'),char(10),char(92)||'n'),char(13),char(92)||'r')||char(39)`;

/** The sqlite statement listing every archive as a SQL row tuple (all archives; small). */
export const archivesRowsSql = `SELECT '(' || ${sqQ("archive")} || ',' || ifnull(${sqQ("unit")},'NULL') || ',' || ifnull(${sqQ("kind")},'NULL') || ',' || ifnull(bytes,0) || ',' || ifnull(files,0) || ',' || ifnull(${sqQ("sha256")},'NULL') || ',' || ifnull(${sqQ("created")},'NULL') || ',' || ifnull(${sqQ("superseded")},'NULL') || ')' FROM archives ORDER BY archive`;

/** The sqlite statement streaming the files of the archives in @IN@ as SQL row tuples. */
export const filesRowsSql = `SELECT '(' || ${sqQ("archive")} || ',' || ${sqQ("path")} || ',' || ifnull(size,0) || ',' || ifnull(CAST(mtime AS INTEGER),'NULL') || ',0)' FROM files WHERE archive IN (@IN@)`;

/** SQL building the staging tables (run before the load; drops stale ones). */
export const stageDdl = (st: { files: string; archives: string }): string => `SET SESSION sql_mode=''; SET SESSION unique_checks=0; SET SESSION foreign_key_checks=0;
DROP TABLE IF EXISTS ${st.files}; DROP TABLE IF EXISTS ${st.archives}; DROP TABLE IF EXISTS ${st.files}_d;
CREATE TABLE ${st.files}(archive VARCHAR(255) NOT NULL, path VARCHAR(4096) NOT NULL, size BIGINT UNSIGNED NOT NULL, mtime_epoch BIGINT NULL, deleted TINYINT NOT NULL DEFAULT 0, basename VARCHAR(255) NULL, dir VARCHAR(4096) NULL, dir_h BINARY(16) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE ${st.archives}(archive VARCHAR(255) NOT NULL, unit VARCHAR(190) NULL, kind VARCHAR(8) NULL, bytes BIGINT UNSIGNED NOT NULL, files BIGINT UNSIGNED NOT NULL, sha256 CHAR(64) NULL, created VARCHAR(20) NULL, superseded VARCHAR(20) NULL, KEY (archive)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;

/** SQL preparing the staged rows (outside the transaction; staging tables only). */
export const prepareSql = (st: { files: string; archives: string }): string => {
  const dirOf = "IF(LOCATE('/', path)>0, LEFT(path, CHAR_LENGTH(path)-CHAR_LENGTH(SUBSTRING_INDEX(path,'/',-1))-1), '')";
  return `SET SESSION sql_mode='';
UPDATE ${st.files} SET basename=SUBSTRING_INDEX(path,'/',-1), dir=${dirOf};
UPDATE ${st.files} SET dir_h=${pathHashSql("dir")};
CREATE TABLE ${st.files}_d(path TEXT NOT NULL, h BINARY(16) NOT NULL, PRIMARY KEY (h)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO ${st.files}_d(path,h) WITH RECURSIVE d(p) AS (SELECT '' UNION SELECT DISTINCT dir FROM ${st.files} UNION SELECT ${parentPathSql("d.p")} FROM d WHERE ${parentPathSql("d.p")} IS NOT NULL) SELECT p, ${pathHashSql("p")} FROM d;`;
};

/** SQL of the apply transaction (DML only). */
export const applySql = (st: { files: string; archives: string }, setName: string, source: string, outDir: string): string => {
  const sn = q(setName);
  return `SET SESSION sql_mode=''; SET SESSION unique_checks=0; SET SESSION foreign_key_checks=0;
START TRANSACTION;
INSERT IGNORE INTO sets(name, source_root, pack_root, status) VALUES (${sn}, ${q(source)}, ${q(outDir)}, 'packed');
UPDATE sets SET pack_root=${q(outDir)}, status='packed' WHERE name=${sn};
SET @sid=(SELECT id FROM sets WHERE name=${sn});
INSERT INTO tars(set_id,name,path,bytes,files,sha256,kind,unit,packed_at,superseded)
  SELECT @sid, a.archive, CONCAT(${q(outDir + "/")}, a.archive), a.bytes, a.files, a.sha256, a.kind, a.unit, a.created, IF(a.superseded IS NULL, NULL, CONCAT(LEFT(a.superseded,10),' 00:00:00'))
  FROM ${st.archives} a WHERE NOT EXISTS (SELECT 1 FROM tars t WHERE t.set_id=@sid AND t.name=a.archive);
INSERT IGNORE INTO dirs(path,h) SELECT path,h FROM ${st.files}_d;
UPDATE dirs c JOIN ${st.files}_d m ON m.h=c.h JOIN dirs p ON p.h=${pathHashSql(parentPathSql("c.path"))} SET c.parent_id=p.id WHERE c.path NOT IN ('','/');
INSERT INTO entries(set_id,tar_id,path,basename,size,mtime,dir_id,deleted)
  SELECT @sid, t.id, f.path, f.basename, IF(f.deleted=1,0,f.size), IF(f.deleted=1 OR f.mtime_epoch IS NULL, NULL, FROM_UNIXTIME(f.mtime_epoch)), d.id, f.deleted
  FROM ${st.files} f JOIN tars t ON t.set_id=@sid AND t.name=f.archive JOIN dirs d ON d.h=f.dir_h;
UPDATE tars t JOIN ${st.archives} a ON a.archive=t.name SET t.superseded=CONCAT(LEFT(a.superseded,10),' 00:00:00') WHERE t.set_id=@sid AND a.superseded IS NOT NULL AND NOT (t.superseded <=> CONCAT(LEFT(a.superseded,10),' 00:00:00'));
UPDATE tars t JOIN (SELECT t2.id, MIN(b.packed_at) np FROM tars t2 LEFT JOIN tars b ON b.set_id=t2.set_id AND b.unit<=>t2.unit AND b.kind='base' AND b.packed_at>t2.packed_at WHERE t2.set_id=@sid GROUP BY t2.id) x ON x.id=t.id
  SET t.superseded=COALESCE(x.np, NOW()) WHERE t.set_id=@sid AND t.superseded IS NULL AND NOT EXISTS (SELECT 1 FROM ${st.archives} a WHERE a.archive=t.name);
UPDATE tars t JOIN (SELECT t2.id, MIN(nx.packed_at) np FROM tars t2 JOIN tars nx ON nx.set_id=t2.set_id AND nx.unit<=>t2.unit AND nx.packed_at>t2.packed_at WHERE t2.set_id=@sid AND t2.kind='diff' GROUP BY t2.id) x ON x.id=t.id
  SET t.superseded=x.np WHERE t.set_id=@sid AND t.kind='diff' AND t.superseded IS NULL;
COMMIT;`;
};

// ---------------------------------------------------------------------------
// host script
// ---------------------------------------------------------------------------

/**
 * Args: MYSQLC SQLITE OUT DDL_SQL PREPARE_SQL APPLY_SQL DROP_SQL ARCHIVES_SELECT FILES_SELECT STAGE_FILES STAGE_ARCHIVES [new archive...]
 * (the new archives). MYSQLC is eval'd with $SQLFILE set. Prints `EXPORTED <archives> <rows>` and `APPLIED`.
 */
export const IMPORT_SCRIPT = String.raw`
export LC_ALL=C
set -f
MYSQLC="$1"; SQLITE="$2"; OUT="$3"; DDL="$4"; PREP="$5"; APPLY="$6"; DROP="$7"; ARCH_Q="$8"; FILES_Q="$9"; shift 9; STF="$1"; STA="$2"; shift 2
[ -f "$SQLITE" ] || { echo "mac-pack catalogue not found: $SQLITE" >&2; exit 3; }
d=$(mktemp -d /tmp/macpack.XXXXXX) || exit 2
trap 'rm -rf "$d"' EXIT
my() { SQLFILE="$1"; eval "$MYSQLC"; }
run() { printf '%s\n' "$2" > "$d/$1.sql"; my "$d/$1.sql" >/dev/null || { echo "step $1 failed" >&2; return 1; }; }
batch() { awk -v T="$1" -v N=${BATCH_ROWS} 'n % N == 0 { if (n > 0) print ";"; printf "INSERT INTO %s VALUES %s", T, $0; n++; next } { printf ",%s", $0; n++ } END { if (n > 0) print ";" }'; }
in=$(printf "'%s'," "$@" | sed 's/,$//')
run ddl "$DDL" || exit 4
# archives table (all archives; small)
sqlite3 "$SQLITE" "$ARCH_Q" | iconv -c -f UTF-8 -t UTF-8 | batch "$STA" > "$d/a.body"
{ echo "SET SESSION sql_mode=''; SET autocommit=0;"; cat "$d/a.body"; echo "COMMIT;"; } > "$d/a.sql"
my "$d/a.sql" >/dev/null || { echo "archive rows insert failed" >&2; exit 5; }
# files of the new archives (quoting done in sqlite) + sidecar deletions
: > "$d/f.rows"
if [ "$#" -gt 0 ]; then
  sqlite3 "$SQLITE" "$(printf '%s' "$FILES_Q" | sed "s|@IN@|$in|")" | iconv -c -f UTF-8 -t UTF-8 >> "$d/f.rows"
  for a in "$@"; do
    sfx=$(printf '%s' "$a" | sed 's/\.tar\.[A-Za-z0-9]*$//')
    gz="$OUT/$sfx.deleted.txt.gz"
    [ -f "$gz" ] || continue
    gunzip -c "$gz" | iconv -c -f UTF-8 -t UTF-8 | awk -v A="$a" 'function esc(s,  r, i, c) { r = ""; for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); if (c == "\\") r = r "\\\\"; else if (c == "\047") r = r "\047\047"; else if (c == "\t") r = r "\\t"; else if (c == "\r") r = r "\\r"; else r = r c } return r } length($0) > 0 { printf "(\047%s\047,\047%s\047,0,NULL,1)\n", esc(A), esc($0) }' >> "$d/f.rows"
  done
  batch "$STF(archive,path,size,mtime_epoch,deleted)" < "$d/f.rows" > "$d/f.body"
  { echo "SET SESSION sql_mode=''; SET SESSION unique_checks=0; SET SESSION foreign_key_checks=0; SET autocommit=0;"; cat "$d/f.body"; echo "COMMIT;"; } > "$d/f.sql"
  my "$d/f.sql" >/dev/null || { echo "files insert failed" >&2; exit 6; }
fi
echo "EXPORTED $# $(wc -l < "$d/f.rows" | tr -d ' ')"
run prep "$PREP" || exit 7
run apply "$APPLY" || { echo "apply failed; nothing was committed, rerun to redo" >&2; run drop "$DROP"; exit 8; }
run drop "$DROP"
echo "APPLIED"
`;

/** The mysql client of the catalogue database as a command string (eval'd with $SQLFILE set). The credentials file is only redirected into the client, never read or printed. */
export const mysqlClientCmd = (cfg: ArchiwareConfig): string => {
  const c = shellQuote(cfg.catalogMysqlContainer);
  const tmp = "/tmp/macpack-$$.sql";
  return `docker cp "$SQLFILE" ${c}:${tmp} >/dev/null && docker exec -i ${c} sh -c ${shellQuote('exec "$(command -v mariadb || command -v mysql)" "$@"')} sql --defaults-extra-file=/dev/stdin --default-character-set=utf8mb4 ${CATALOG_DB} -e "source ${tmp}" < ${shellQuote(cfg.catalogDbCnf)}; mrc=$?; docker exec ${c} rm -f ${tmp} >/dev/null 2>&1; [ "$mrc" -eq 0 ]`;
};


// ---------------------------------------------------------------------------
// reading the source catalogue
// ---------------------------------------------------------------------------

interface MpArchive {
  archive: string;
  unit: string | null;
  kind: string;
  bytes: number;
  files: number;
  sha256: string | null;
  created: string | null;
  superseded: string | null;
}

/** 'YYYY-MM-DD HH:MM:SS' -> DATETIME text; 'YYYY-MM-DD' -> midnight. */
const dtOf = (s: string | null): string | null => (s ? `${s.replace(/[:-]/g, " ").replace(/ $/, "")}${s.length <= 10 ? " 00:00:00" : ""}` : null);

/** Read the mac-pack archives table on the host (read-only). */
async function readArchives(cfg: ArchiwareConfig, sqlite: string): Promise<MpArchive[]> {
  const r = await runScript(cfg, `sqlite3 -separator '|' "$1" "SELECT archive, COALESCE(unit,''), kind, bytes, files, COALESCE(sha256,''), COALESCE(created,''), COALESCE(superseded,'') FROM archives ORDER BY created, archive"`, [sqlite]);
  if (r.rc !== 0) throw new P5Error(`cannot read the mac-pack catalogue ${sqlite}: ${r.stderr.split("\n").filter(Boolean)[0] ?? `exit ${r.rc}`}`);
  return r.stdout.split("\n").filter(Boolean).map((l) => {
    const f = l.split("|");
    return { archive: f[0], unit: f[1] === "" ? null : f[1], kind: f[2], bytes: Number(f[3]), files: Number(f[4]), sha256: f[5] === "" ? null : f[5], created: f[6] === "" ? null : f[6], superseded: f[7] === "" ? null : f[7] };
  });
}

// ---------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------

export interface MacPackImportOpts {
  set?: string;
  outDir?: string;
  source?: string;
  all?: boolean;
  confirm: boolean;
}

interface ImportPlan {
  set: string;
  outDir: string;
  sqlite: string;
  archivesTotal: number;
  newArchives: { archive: string; kind: string; unit: string | null; packedAt: string | null; files: number; bytes: number }[];
  existingArchives: number;
  toSupersede: { archive: string; superseded: string | null; reason: "source" | "next-archive" | "removed-from-source" }[];
  newFiles: number;
  newBytes: number;
}

/** What an import WOULD do, read from the sqlite on the host; writes nothing. */
async function planOne(cfg: ArchiwareConfig, s: MacPackSet): Promise<ImportPlan> {
  const sqlite = `${s.outDir}/catalog/mac-pack.sqlite`;
  const archives = await readArchives(cfg, sqlite);
  const setRow = await sql(cfg, `SELECT id FROM sets WHERE name=${q(s.name)}`);
  const have = setRow[0] ? new Set((await sql(cfg, `SELECT name, superseded FROM tars WHERE set_id=${setRow[0][0]}`)).map((r) => r[0])) : new Set<string>();
  const fresh = archives.filter((a) => !have.has(a.archive));
  // preview of the derived supersession (source values + next-archive rule), newest packed_at wins per unit
  const toSupersede: ImportPlan["toSupersede"] = [];
  const byUnit = new Map<string, MpArchive[]>();
  for (const a of archives) byUnit.set(a.unit ?? "", [...(byUnit.get(a.unit ?? "") ?? []), a]);
  for (const list of byUnit.values()) {
    list.sort((x, y) => ((x.created ?? "") < (y.created ?? "") ? -1 : 1));
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.superseded) {
        toSupersede.push({ archive: a.archive, superseded: dtOf(a.superseded), reason: "source" });
        continue;
      }
      if (a.kind !== "diff") continue;
      const next = list.slice(i + 1).find((x) => (x.created ?? "") > (a.created ?? ""));
      if (next && !have.has(a.archive)) toSupersede.push({ archive: a.archive, superseded: dtOf(next.created), reason: "next-archive" });
    }
  }
  const allNames = new Set(archives.map((a) => a.archive));
  for (const h of have) if (!allNames.has(h)) toSupersede.push({ archive: h, superseded: null, reason: "removed-from-source" });
  return { set: s.name, outDir: s.outDir, sqlite, archivesTotal: archives.length, newArchives: fresh.map((a) => ({ archive: a.archive, kind: a.kind, unit: a.unit, packedAt: a.created, files: a.files, bytes: a.bytes })), existingArchives: archives.length - fresh.length, toSupersede, newFiles: fresh.reduce((x, a) => x + a.files, 0), newBytes: fresh.reduce((x, a) => x + a.bytes, 0) };
}

/** The argument list of IMPORT_SCRIPT for one set and the names of its new archives (also used by the tests). */
export function importArgs(s: MacPackSet, mysqlc: string, sqlite: string, fresh: string[]): string[] {
  const st = stageTables(s.name);
  const drop = `DROP TABLE IF EXISTS ${st.files}; DROP TABLE IF EXISTS ${st.archives}; DROP TABLE IF EXISTS ${st.files}_d;`;
  return [mysqlc, sqlite, s.outDir, stageDdl(st), prepareSql(st), applySql(st, s.name, s.source ?? `macpack:${s.name}`, s.outDir), drop, archivesRowsSql, filesRowsSql, st.files, st.archives, ...fresh];
}

async function importOne(cfg: ArchiwareConfig, s: MacPackSet, mysqlc: string, progress: Progress): Promise<{ set: string; importedArchives: number; importedFiles: number; importedBytes: number; skippedArchives: number; supersededNotNull: number }> {
  const sqlite = `${s.outDir}/catalog/mac-pack.sqlite`;
  const archives = await readArchives(cfg, sqlite);
  const setRow = await sql(cfg, `SELECT id FROM sets WHERE name=${q(s.name)}`);
  // a set of another kind (packed from a directory) must not be overwritten by a mac-pack import
  if (setRow[0]) {
    const root = (await sql(cfg, `SELECT source_root FROM sets WHERE id=${setRow[0][0]}`))[0]?.[0] ?? "";
    if (!root.startsWith("macpack:") && root !== (s.source ?? `macpack:${s.name}`)) throw new P5Error(`set ${s.name} exists as a packed set (source ${root}); use another name or catalog_drop it first`);
  }
  const have = setRow[0] ? new Set((await sql(cfg, `SELECT name FROM tars WHERE set_id=${setRow[0][0]}`)).map((r) => r[0])) : new Set<string>();
  const fresh = archives.filter((a) => !have.has(a.archive));
  for (const a of archives) if (!ARCHIVE_RE.test(a.archive)) throw new P5Error(`unsupported characters in archive name ${JSON.stringify(a.archive)}`);
  const args = importArgs(s, mysqlc, sqlite, fresh.map((a) => a.archive));
  const r = await runScript(cfg, IMPORT_SCRIPT, args, { timeoutMs: 6 * 3600_000 });
  if (r.rc !== 0 || !r.stdout.includes("APPLIED")) throw new P5Error(`import failed (exit ${r.rc}): ${r.stderr.split("\n").filter(Boolean).slice(-2).join(" | ")}`);
  const line = r.stdout.split("\n").find((l) => l.startsWith("EXPORTED"));
  const importedFiles = line ? Number(line.split(" ")[2] ?? 0) : 0;
  const sid = (await sql(cfg, `SELECT id FROM sets WHERE name=${q(s.name)}`))[0][0];
  await catalogPresenceRebuild(cfg, { set: s.name }, progress);
  const supersededNotNull = Number((await sql(cfg, `SELECT COUNT(*) FROM tars WHERE set_id=${sid} AND superseded IS NOT NULL`))[0][0] ?? 0);
  return { set: s.name, importedArchives: fresh.length, importedFiles, importedBytes: fresh.reduce((x, a) => x + a.bytes, 0), skippedArchives: archives.length - fresh.length, supersededNotNull };
}

/** Import mac-pack catalogues into the file catalogue. Without confirm: report only, nothing is written. */
export async function importMacPack(cfg: ArchiwareConfig, opts: MacPackImportOpts, progress: Progress = noProgress, mysqlc = mysqlClientCmd(cfg)) {
  let sets: MacPackSet[];
  if (opts.all) {
    sets = cfg.macpackSets;
    if (sets.length === 0) throw new P5Error("config macpackSets is empty (--all imports every entry of it)");
  } else {
    if (!opts.set) throw new P5Error("usage: catalog_import_macpack --set NAME [--out <dir on the P5 host>] [--source LABEL] | --all");
    if (!SET_RE.test(opts.set)) throw new P5Error(`invalid set name "${opts.set}" (letters, digits, . _ -)`);
    const conf = cfg.macpackSets.find((s) => s.name === opts.set);
    const outDir = ((opts.outDir ?? conf?.outDir ?? "").replace(/\/+$/, "") || "");
    if (!outDir.startsWith("/")) throw new P5Error("outDir must be an absolute path on the P5 host (argument --out or config macpackSets)");
    sets = [{ name: opts.set, outDir, source: opts.source ?? conf?.source }];
  }
  const plans: ImportPlan[] = [];
  for (const s of sets) plans.push(await planOne(cfg, s));
  if (!opts.confirm) {
    return {
      confirmationRequired: true as const,
      sets: plans.map((p) => ({ ...p, note: "plan only; nothing was written" })),
      totals: { archives: plans.reduce((x, p) => x + p.newArchives.length, 0), files: plans.reduce((x, p) => x + p.newFiles, 0), bytes: plans.reduce((x, p) => x + p.newBytes, 0) },
      note: "confirm to import: new archives into tars with their files into entries (deleted paths from the .deleted.txt.gz sidecars as deleted=1), dirs with parent chain, derived supersession; existing archives are skipped except their superseded date",
    };
  }
  const has = (await sql(cfg, `SELECT COUNT(*) FROM information_schema.columns WHERE table_schema='${CATALOG_DB}' AND table_name='tars' AND column_name='packed_at'`))[0]?.[0] ?? "0";
  if (Number(has) === 0) await catalogInit(cfg);
  const results = [];
  for (const s of sets) {
    progress(`importing ${s.name} from ${s.outDir}`);
    results.push(await importOne(cfg, s, mysqlc, progress));
  }
  return { confirmationRequired: false as const, imported: results, totals: { archives: results.reduce((x, r) => x + r.importedArchives, 0), files: results.reduce((x, r) => x + r.importedFiles, 0), bytes: results.reduce((x, r) => x + r.importedBytes, 0) } };
}
