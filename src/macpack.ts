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
 * Host-script / bulk-path design (a real catalogue is 7 GB / millions of rows):
 * - Two bash scripts run on the P5 host per import. Each takes its mysql client as a COMMAND STRING ($1,
 *   MYSQLC): production passes `docker exec -i <container> sh -c 'exec "$(command -v mariadb || command -v mysql)" "$@"' sql
 *   --defaults-extra-file=/dev/stdin ...` with the credentials file redirected in (`< <cnf>` — never read or
 *   printed here), exactly like pack's TAR_SCRIPT; a test passes `mysql --no-defaults -S <socket> -uroot ...`
 *   pointing at a local mysqld. The scripts also take the database name, so they are self-contained.
 * - BULK: `sqlite3 -separator '\t'` streams the files of the NEW archives; SQL replace() escapes backslash,
 *   tab and newline (\t \n \r) so the stream survives MySQL's default ESCAPED BY '\\'. awk turns the stream
 *   into multi-row INSERTs (5000 rows per statement) into a real keyless staging table mp_stage_<set>_f with
 *   session unique_checks=0 foreign_key_checks=0; gzcat reads each new diff's .deleted.txt.gz sidecar into
 *   deleted=1 rows the same way. The SQL goes to one file, `docker cp` + `-e "source"` like pack does.
 * - APPLY is ONE transaction: set-based INSERT..SELECT from staging into tars / entries, dirs (hash-unique)
 *   with the full ancestor chain via a recursive CTE, entries.dir_id, derived supersession, sync of
 *   `superseded` for existing archives; then DROP of the staging tables. A crash leaves nothing half-written
 *   (the next run redoes it); the staging tables are also dropped at the start so an earlier crashed run
 *   cannot leave stale rows.
 */

import type { ArchiwareConfig, MacPackSet } from "./config.js";
import { CATALOG_DB, catalogInit, q, runRemote, runScript, sql, type Progress } from "./catalog.js";
import { parentPathSql, pathHashSql } from "./indexschema.js";
import { P5Error, shellQuote } from "./transport.js";

const noProgress: Progress = () => undefined;
const SET_RE = /^[A-Za-z0-9._-]+$/;

/** staging table names of one set (real tables, dropped by the import). Dots in a set name become underscores in table names. */
const stageT = (set: string) => {
  const p = set.replaceAll(".", "_");
  return { files: `mp_stage_${p}_f`, archives: `mp_stage_${p}_a` };
};

// ---------------------------------------------------------------------------
// host scripts
// ---------------------------------------------------------------------------

/**
 * Reads the mac-pack sqlite and fills the staging tables: full archive rows of the NEW archives (args 7+),
 * their files (tab stream, SQL-escaped) and the deleted paths of their .deleted.txt.gz sidecars. The client
 * The client command (words before `--`) is run unquoted: it reads SQL on stdin, --database selects the catalogue db through it.
 * Args: MYSQLC ARG... -- SQLITE OUT DB STAGES STAGEA [archive...] — everything before `--` is the client
 * command (so a caller can pass `mysql ... < cnf` as several words; it is run unquoted).
 */
export const EXPORT_SCRIPT = String.raw`
export LC_ALL=C
MYSQLC="$1"; shift
while [ "$1" != "--" ]; do MYSQLC="$MYSQLC $1"; shift; done; shift
set -f
SQLITE="$1"; OUT="$2"; DB="$3"; ST="$4"; SA="$5"; shift 5
[ -f "$SQLITE" ] || { echo "mac-pack catalogue not found: $SQLITE" >&2; exit 3; }
sqlite3 "$SQLITE" "SELECT 1" >/dev/null || { echo "not a readable sqlite: $SQLITE" >&2; exit 3; }
d=$(mktemp -d /tmp/macpack.XXXXXX) || exit 2
trap 'rm -rf "$d"' EXIT
printf '%s\n' "$@" > "$d/newwant"
# staging tables (dropped first: a crashed earlier run must not leave rows behind)
"$MYSQLC" --database="$DB" -e "SET SESSION sql_mode=''; SET SESSION unique_checks=0; SET SESSION foreign_key_checks=0; DROP TABLE IF EXISTS \${ST}; DROP TABLE IF EXISTS \${SA}; CREATE TABLE \${ST}(archive VARCHAR(255) NOT NULL, path VARCHAR(4096) NOT NULL, basename VARCHAR(255) NOT NULL, size BIGINT UNSIGNED NOT NULL, mtime DATETIME NULL, deleted TINYINT NOT NULL DEFAULT 0) ENGINE=InnoDB; CREATE TABLE \${SA}(archive VARCHAR(255) NOT NULL, unit VARCHAR(190) NULL, kind VARCHAR(8) NULL, bytes BIGINT UNSIGNED NOT NULL, files BIGINT UNSIGNED NOT NULL, sha256 CHAR(64) NULL, packed_at DATETIME NULL, superseded DATETIME NULL) ENGINE=InnoDB;" >/dev/null || { echo "cannot create the staging tables" >&2; exit 4; }
# archive rows of the new archives: created 'YYYY-MM-DD HH:MM:SS' -> datetime, superseded 'YYYY-MM-DD' -> +00:00:00
sqlite3 -separator '|' "$SQLITE" "SELECT archive, COALESCE(unit,''), kind, bytes, files, COALESCE(sha256,''), COALESCE(created,''), COALESCE(superseded,'') FROM archives" | awk -F'|' 'NR==FNR{want[$1]=1;next} want[$1]{c=$7; gsub(/[:-]/," ",c); s=$8; printf "(%s,%s,%s,%s,%s,%s,\047%s\047,%s)\n", "\047" $1 "\047", ($2==""?"NULL":"\047" $2 "\047"), $3, $4, $5, ($6==""?"NULL":"\047" $6 "\047"), c " 00:00:00", (s==""?"NULL":"\047" s " 00:00:00\047") }' "$d/newwant" - > "$d/a.rows"
{ echo "SET autocommit=0;"; echo "START TRANSACTION;"; if [ -s "$d/a.rows" ]; then printf 'INSERT INTO %s(archive,unit,kind,bytes,files,sha256,packed_at,superseded) VALUES ' "$SA"; paste -sd, "$d/a.rows"; echo ";"; fi; echo "COMMIT;"
} > "$d/a.sql"
"$MYSQLC" --database="$DB" < "$d/a.sql" >/dev/null || { echo "archive rows insert failed" >&2; exit 5; }
# files of the new archives: tab stream, SQL-escaped so ESCAPED BY '\\' reads it back (\t \n \r)
sqlite3 -separator '\t' "$SQLITE" "SELECT archive, path, size, mtime FROM files WHERE archive IN (SELECT archive FROM archives)" | awk -F'\t' 'NR==FNR{want[$1]=1;next} want[$1]{gsub(/\\/,"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\",$2); gsub(/\t/,"\\\\t",$2); gsub(/\n/,"\\\\n",$2); gsub(/\r/,"\\\\r",$2); b=$2; sub(/.*\//,"",b); printf "(%s,%s,%s,%s,%s,0)\n", "\047" $1 "\047", "\047" $2 "\047", "\047" b "\047", $3, ((NF>=4 && $4 ~ /^[0-9]+$/) ? "FROM_UNIXTIME(" $4 ")" : "NULL") }' "$d/newwant" - > "$d/f.rows"
# sidecar deletions of the new diffs: one deleted path per line, size 0, mtime NULL
while IFS= read -r a; do
  sfx=$(printf '%s' "$a" | sed 's/\.tar\.[A-Za-z0-9]*$//; s/\.tar$//')
  gz="$OUT/$sfx.deleted.txt.gz"
  [ -f "$gz" ] || continue
  gunzip -c "$gz" | awk -v A="$a" '{gsub(/\\/,"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"); gsub(/\t/,"\\\\t"); gsub(/\n/,"\\\\n"); gsub(/\r/,"\\\\r"); if (length($0)>0) { b=$0; sub(/.*\//,"",b); printf "(%s,%s,%s,0,NULL,1)\n", "\047" A "\047", "\047" $0 "\047", "\047" b "\047" }}' >> "$d/f.rows"
done < "$d/newwant"
# multi-row INSERTs, 5000 rows per statement
awk -v SA="$SA" 'function flush(){ if(n>0) print ";" ; n=0 } { if(n%5000==0){ flush(); printf "INSERT INTO %s(archive,path,basename,size,mtime,deleted) VALUES %s", SA, $0; n=1 } else { printf ",%s", $0; n++ } } END{flush()}' "$d/f.rows" > "$d/f.sql"
{ echo "SET autocommit=0;"; echo "START TRANSACTION;"; cat "$d/f.sql"; echo "COMMIT;"; } > "$d/f2.sql"
if [ -s "$d/f.sql" ]; then "$MYSQLC" --database="$DB" < "$d/f2.sql" >/dev/null || { echo "files insert failed" >&2; exit 6; }; fi
echo "EXPORTED $(wc -l < "$d/a.rows" | tr -d ' ') $(wc -l < "$d/f.rows" | tr -d ' ')"
`;

/**
 * Applies everything in ONE transaction: tars + entries from the staging tables, dirs (hash-unique) with all
 * ancestors and parent_id, entries.dir_id, derived supersession, sync of `superseded` for existing archives;
 * then drops the staging tables (the set row is created here, in the same transaction). Args: MYSQLC ARG... -- DB SET OUT STAGES STAGEA
 */
export const APPLY_SCRIPT = String.raw`
export LC_ALL=C
MYSQLC="$1"; shift
while [ "$1" != "--" ]; do MYSQLC="$MYSQLC $1"; shift; done; shift
set -f
DB="$1"; SETN="$2"; OUT="$3"; ST="$4"; SA="$5"
T="mp_tmp_\${ST}_tars"; D="mp_tmp_\${ST}_dirs"; S="mp_\${ST}_set"
E="IF(LOCATE('/', f.path)>0, LEFT(f.path, CHAR_LENGTH(f.path)-CHAR_LENGTH(SUBSTRING_INDEX(f.path,'/',-1))-1), '')"
{
  echo "SET autocommit=0;"
  echo "START TRANSACTION;"
  echo "SET SESSION sql_mode=''; SET SESSION unique_checks=0; SET SESSION foreign_key_checks=0;"
  # the set row (created if missing)
  echo "INSERT IGNORE INTO $S(name, source_root, pack_root, status) VALUES ('$SETN', CONCAT('macpack:', '$SETN'), '$OUT', 'packed');"
  echo "UPDATE sets SET status='packed', pack_root='$OUT' WHERE name='$SETN';"
  echo "DROP TABLE IF EXISTS $T;"
  echo "CREATE TABLE $T(id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, archive VARCHAR(255) NOT NULL, UNIQUE KEY ua (archive)) ENGINE=InnoDB;"
  # tars: new archives only (path = OUT + '/' + archive); the auto-increment ids are this run's tar ids
  echo "INSERT INTO tars(set_id,name,path,bytes,files,sha256,kind,unit,packed_at,superseded) SELECT $S.id, a.archive, CONCAT('$OUT/', a.archive), a.bytes, a.files, a.sha256, a.kind, a.unit, a.packed_at, a.superseded FROM $SA a LEFT JOIN tars t ON t.set_id=$S.id AND t.name=a.archive WHERE t.id IS NULL;"
  echo "INSERT INTO $T(archive) SELECT a.archive FROM $SA a JOIN tars t ON t.set_id=$S.id AND t.name=a.archive;"
  # entries: path/basename/size/mtime/deleted from staging, tar by archive name
  echo "INSERT INTO entries(set_id,tar_id,path,basename,size,mtime,deleted) SELECT $S.id, t.id, f.path, f.basename, f.size, f.mtime, f.deleted FROM $ST f JOIN $T tr ON tr.archive=f.archive JOIN tars t ON t.set_id=$S.id AND t.name=tr.archive;"
  # dirs: every directory of every entry plus all ancestors (recursive), INSERT IGNORE by hash; '' is the root row
  echo "DROP TABLE IF EXISTS $D;"
  echo "CREATE TABLE $D(id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, path TEXT NOT NULL, h BINARY(16) NOT NULL, UNIQUE KEY uh (h)) ENGINE=InnoDB;"
  echo "INSERT IGNORE INTO $D(path,h) WITH RECURSIVE d(p) AS (SELECT $E FROM $ST UNION ALL SELECT ${parentPathSql("d.p")} FROM d WHERE ${parentPathSql("d.p")} IS NOT NULL AND d.p NOT IN ('','/')) SELECT DISTINCT p, ${pathHashSql("p")} FROM d;"
  echo "INSERT IGNORE INTO dirs(path,h) SELECT path,h FROM $D;"
  # parent chain: every dir row of this import (its ancestors exist now; the '' row keeps NULL parent)
  echo "UPDATE dirs c JOIN $D m ON m.h=c.h JOIN dirs p ON p.h=${pathHashSql(parentPathSql("c.path"))} SET c.parent_id=p.id WHERE c.path NOT IN ('','/');"
  # link entries to their directory
  echo "UPDATE entries e JOIN $ST f ON f.path=e.path AND f.basename=e.basename JOIN $D m ON m.h=${pathHashSql("IF(LOCATE('/', e.path)>0, LEFT(e.path, CHAR_LENGTH(e.path)-CHAR_LENGTH(SUBSTRING_INDEX(e.path,'/',-1))-1), '')")} SET e.dir_id=m.id WHERE e.set_id=$S.id AND e.dir_id IS NULL;"
  # derived supersession (a): a diff is superseded at the packed_at of the next archive (any kind) of its set+unit
  echo "UPDATE tars t JOIN tars nx ON nx.set_id=t.set_id AND nx.unit<=>t.unit AND nx.packed_at>t.packed_at SET t.superseded=nx.packed_at WHERE t.set_id=$S.id AND t.kind='diff' AND t.superseded IS NULL;"
  # derived supersession (b): a tar mac-pack removed (not in its archives table anymore, or superseded there)
  echo "UPDATE tars t LEFT JOIN $SA sa ON sa.archive=t.name SET t.superseded=COALESCE((SELECT MIN(b.packed_at) FROM tars b WHERE b.set_id=$S.id AND b.unit<=>t.unit AND b.kind='base' AND b.packed_at>t.packed_at), NOW()) WHERE t.set_id=$S.id AND t.superseded IS NULL AND (sa.archive IS NULL OR sa.superseded IS NOT NULL);"
  # sync superseded of existing archives from the source (new rows already carry it)
  echo "UPDATE tars t JOIN $SA sa ON sa.archive=t.name SET t.superseded=sa.superseded WHERE t.set_id=$S.id AND t.id NOT IN (SELECT id FROM $T);"
  echo "COMMIT;"
  echo "DROP TABLE IF EXISTS $ST; DROP TABLE IF EXISTS $SA; DROP TABLE IF EXISTS $D; DROP TABLE IF EXISTS $T;"
} > "/tmp/macpack-apply-$$.sql"
"$MYSQLC" --database="$DB" < "/tmp/macpack-apply-$$.sql" >/dev/null
rc=$?
rm -f "/tmp/macpack-apply-$$.sql"
if [ "$rc" -ne 0 ]; then echo "apply failed (mysql rc=$rc); nothing was committed, rerun to redo" >&2; exit 8; fi
echo "APPLIED"
`;

/** The mysql client of the catalogue database as a command string: reads SQL on stdin, --database selects it. The credentials file is only redirected into it, never read or printed. */
export const mysqlClientCmd = (cfg: ArchiwareConfig): string => `docker exec -i ${shellQuote(cfg.catalogMysqlContainer)} sh -c ${shellQuote('exec "$(command -v mariadb || command -v mysql)" "$@"')} sql --defaults-extra-file=/dev/stdin --default-character-set=utf8mb4 < ${shellQuote(cfg.catalogDbCnf)}`;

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

async function importOne(cfg: ArchiwareConfig, s: MacPackSet, mysqlc: string, progress: Progress): Promise<{ set: string; importedArchives: number; importedFiles: number; importedBytes: number; skippedArchives: number; supersededNotNull: number }> {
  const sqlite = `${s.outDir}/catalog/mac-pack.sqlite`;
  const archives = await readArchives(cfg, sqlite);
  const setRow = await sql(cfg, `SELECT id FROM sets WHERE name=${q(s.name)}`);
  // a set name of another kind (packed) must not be overwritten by a mac-pack import
  if (setRow[0]) {
    const root = (await sql(cfg, `SELECT source_root FROM sets WHERE id=${setRow[0][0]}`))[0]?.[0] ?? "";
    if (!root.startsWith("macpack:") && root !== (s.source ?? `macpack:${s.name}`)) throw new P5Error(`set ${s.name} exists as a packed set (source ${root}); use another name or catalog_drop it first`);
  }
  const have = setRow[0] ? new Set((await sql(cfg, `SELECT name FROM tars WHERE set_id=${setRow[0][0]}`)).map((r) => r[0])) : new Set<string>();
  const fresh = archives.filter((a) => !have.has(a.archive));
  const { files: stF, archives: stA } = stageT(s.name);
  let importedFiles = 0;
  if (fresh.length > 0) {
    progress(`exporting ${fresh.length} archive(s) from ${sqlite}`);
    const r = await runRemote(cfg, `bash -c ${shellQuote(EXPORT_SCRIPT)} macpack ${[mysqlc, "--", sqlite, s.outDir, CATALOG_DB, stF, stA, ...fresh.map((a) => a.archive)].map(shellQuote).join(" ")}`, { timeoutMs: 6 * 3600_000 });
    if (r.rc !== 0) throw new P5Error(`export failed (exit ${r.rc}): ${r.stderr.split("\n").filter((x) => !/Using a password/.test(x)).slice(-2).join(" | ")}`);
    const line = r.stdout.split("\n").find((l) => l.startsWith("EXPORTED"));
    importedFiles = line ? Number(line.split(" ")[2] ?? 0) : 0;
  }
  progress(`applying ${fresh.length} archive(s), ${importedFiles} file row(s)`);
  const ar = await runRemote(cfg, `bash -c ${shellQuote(APPLY_SCRIPT)} macpack ${[mysqlc, "--", CATALOG_DB, s.name, s.outDir, stF, stA].map(shellQuote).join(" ")}`, { timeoutMs: 6 * 3600_000 });
  if (ar.rc !== 0 || !ar.stdout.includes("APPLIED")) throw new P5Error(`import apply failed (exit ${ar.rc}): ${ar.stderr.split("\n").filter((x) => !/Using a password/.test(x)).slice(-2).join(" | ")}`);
  const sid = (await sql(cfg, `SELECT id FROM sets WHERE name=${q(s.name)}`))[0][0];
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
