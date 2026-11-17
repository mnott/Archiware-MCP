/**
 * dir_presence: when does a directory (with everything below it) hold a visible file. The restore browser (web/src/explore.ts)
 * answers "show this folder?" with one indexed lookup instead of a scan of the whole subtree.
 *
 *   src       'p5:<client>' or 'set:<set id>'
 *   dir_id    dirs.id
 *   first_at  earliest time any file in the subtree became visible (P5 btime / tar packed_at), unix seconds
 *   last_at   latest time the subtree stops having a visible file; NULL = it still has files
 *
 * The folder is shown at `at` when first_at <= at AND (last_at IS NULL OR last_at > at). Known approximation: a folder whose
 * files were all deleted and re-added later shows during the gap; for sets an entry also ends at the first later deletion marker
 * of its name, but newest-wins between versions is not evaluated (a folder keeps showing while any non-ended version exists).
 *
 * Built from the per-directory aggregates and rolled up the parent_id chain in SQL, one level per pass through the scratch
 * tables dir_presence_work / dir_presence_del (never in node memory; both dropped at the end of a rebuild).
 */
/** Scratch table of the set rebuild: the deletion markers of one set, keyed so the join against entries is indexed. Created and
 * dropped per rebuild; kept in SCHEMA too so an older database has it before the first rebuild after an upgrade. */
const DEL_TABLE = `CREATE TABLE IF NOT EXISTS dir_presence_del (
  dir_id BIGINT UNSIGNED NOT NULL,
  basename VARCHAR(255) NOT NULL,
  dt BIGINT NOT NULL,
  KEY ix_del_dir_basename (dir_id, basename(100))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

export const SCHEMA_PRESENCE: string[] = [
  `CREATE TABLE IF NOT EXISTS dir_presence (
  src VARCHAR(80) NOT NULL,
  dir_id BIGINT UNSIGNED NOT NULL,
  first_at BIGINT NOT NULL,
  last_at BIGINT NULL,
  PRIMARY KEY (src, dir_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS dir_presence_work (
  src VARCHAR(80) NOT NULL,
  lvl INT NOT NULL,
  dir_id BIGINT UNSIGNED NOT NULL,
  first_at BIGINT NOT NULL,
  last_at BIGINT NULL,
  PRIMARY KEY (src, lvl, dir_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  DEL_TABLE,
];

/** runs one statement, returns the rows as arrays of strings (like catalog.ts sql) */
export type Run = (statement: string) => Promise<string[][]>;
const MAX_DEPTH = 256;
const quote = (s: string): string => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;

/** merge of two last_at values: NULL (still has files) wins, else the later end */
const MERGE_LAST = "IF(dir_presence.last_at IS NULL OR VALUES(last_at) IS NULL, NULL, GREATEST(dir_presence.last_at, VALUES(last_at)))";

/** Rebuild the rows of one source: direct aggregates (`directSql` yields dir_id, first_at, last_at) rolled up to every ancestor. */
async function rebuild(run: Run, src: string, directSql: string): Promise<void> {
  const s = quote(src);
  await run(`DELETE FROM dir_presence WHERE src=${s}`);
  // the roll-up is deterministic from the level-0 rows: the work table is recreated, so a leftover row of an interrupted run cannot survive into this one
  await run(`DROP TABLE IF EXISTS dir_presence_work`);
  await run(SCHEMA_PRESENCE[1]);
  await run(`INSERT INTO dir_presence_work(src,lvl,dir_id,first_at,last_at) SELECT ${s}, 0, x.dir_id, x.first_at, x.last_at FROM (${directSql}) x`);
  await run(`INSERT INTO dir_presence(src,dir_id,first_at,last_at) SELECT src, dir_id, first_at, last_at FROM dir_presence_work WHERE src=${s} AND lvl=0`);
  for (let lvl = 1; lvl <= MAX_DEPTH; lvl++) {
    await run(`INSERT INTO dir_presence_work(src,lvl,dir_id,first_at,last_at) SELECT ${s}, ${lvl}, d.parent_id, MIN(w.first_at), IF(SUM(w.last_at IS NULL)>0, NULL, MAX(w.last_at)) FROM dir_presence_work w JOIN dirs d ON d.id=w.dir_id WHERE w.src=${s} AND w.lvl=${lvl - 1} AND d.parent_id IS NOT NULL AND d.parent_id<>d.id GROUP BY d.parent_id`);
    await run(`INSERT INTO dir_presence(src,dir_id,first_at,last_at) SELECT src, dir_id, first_at, last_at FROM dir_presence_work WHERE src=${s} AND lvl=${lvl} ON DUPLICATE KEY UPDATE first_at=LEAST(dir_presence.first_at, VALUES(first_at)), last_at=${MERGE_LAST}`);
    const n = Number((await run(`SELECT COUNT(*) FROM dir_presence_work WHERE src=${s} AND lvl=${lvl}`))[0]?.[0] ?? 0);
    if (n === 0) break;
  }
  await run(`DROP TABLE IF EXISTS dir_presence_work`);
}

/** One P5 client. Rows of type 1 (not files) do not count, like the viewer's visibility rule. */
export function rebuildP5Presence(run: Run, client: string): Promise<void> {
  return rebuild(run, `p5:${client}`, `SELECT f.dir_id AS dir_id, MIN(f.btime) AS first_at, IF(SUM(f.dtime=0)>0, NULL, MAX(f.dtime)) AS last_at FROM p5_files f WHERE f.client=${quote(client)} AND f.type<>1 GROUP BY f.dir_id`);
}

/**
 * One set by id: non-deleted entries of tars with a packed_at. An entry ends at the earlier of its tar's superseded date and the
 * first later deletion marker (deleted=1 entry of the same name in the same directory); with neither it is current (NULL).
 * The markers are first materialised into dir_presence_del (one scan over the set's entries) and joined on (dir_id, basename):
 * as a derived table MariaDB merges it and joins e2 via ix_entries_basename alone, so every live entry fans out to all entries
 * of the same basename in the whole set (.DS_Store, index.js, ... hundreds of thousands each) before dir_id filters — 17M rows
 * ran 2.5 h and was killed. With its own index the join is one probe per entry, linear in the number of entries.
 */
export async function rebuildSetPresence(run: Run, setId: number): Promise<void> {
  const id = Math.floor(Number(setId));
  const big = "4294967295";
  const end = `LEAST(COALESCE(UNIX_TIMESTAMP(t.superseded), ${big}), COALESCE(dl.dt, ${big}))`;
  await run(`DROP TABLE IF EXISTS dir_presence_del`);
  await run(SCHEMA_PRESENCE[2]);
  try {
    await run(`INSERT INTO dir_presence_del(dir_id,basename,dt) SELECT e2.dir_id, e2.basename, UNIX_TIMESTAMP(t2.packed_at) FROM entries e2 JOIN tars t2 ON t2.id=e2.tar_id WHERE e2.set_id=${id} AND e2.deleted=1 AND e2.dir_id IS NOT NULL AND t2.packed_at IS NOT NULL`);
    await rebuild(run, `set:${id}`, `SELECT e.dir_id AS dir_id, MIN(UNIX_TIMESTAMP(t.packed_at)) AS first_at, IF(SUM(${end}=${big})>0, NULL, MAX(${end})) AS last_at FROM entries e JOIN tars t ON t.id=e.tar_id LEFT JOIN dir_presence_del dl ON dl.dir_id=e.dir_id AND dl.basename=e.basename AND dl.dt>UNIX_TIMESTAMP(t.packed_at) WHERE e.set_id=${id} AND e.deleted=0 AND e.dir_id IS NOT NULL AND t.packed_at IS NOT NULL GROUP BY e.dir_id`);
  } finally {
    await run(`DROP TABLE IF EXISTS dir_presence_del`);
  }
}
