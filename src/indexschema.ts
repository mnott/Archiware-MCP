/**
 * Tables of the unified file index in the catalogue database (see findfile.ts, indexsync.ts).
 * Kept free of imports so catalog.ts can include them in its SCHEMA without a cycle.
 *
 * names     distinct file names (one row per distinct name, hash column = UNHEX(LEFT(SHA2(raw bytes,256),32)) is the uniqueness key,
 *           the prefix index serves anchored globs like "report*"; substring search scans this table, not the file rows)
 * dirs      distinct parent directories (a full path is never stored per file row); parent_id = the directory one level up
 *           (P5 paths are absolute, root '/'; mac-pack/tar paths are relative, root ''), served by ix_dirs_parent; ix_dirs_path
 *           answers "every directory below X" as a range. Used by /explore (see docs/web-viewer.md).
 * p5_dirs   P5 directory entity id (eid) -> dirs row, per client: how file rows find their directory
 * p5_files  one row per version row of P5's backup index (client, eid = entity, btime = backup time)
 * index_state  per source and client: how far the extract got (last_id = highest P5 element id read, last_btime = newest
 *           backup time read, rows = rows processed)
 */
export const SCHEMA_INDEX: string[] = [
  `CREATE TABLE IF NOT EXISTS names (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(1024) NOT NULL,
  h BINARY(16) NOT NULL,
  UNIQUE KEY uq_names_h (h),
  KEY ix_names_name (name(100))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS dirs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  path TEXT NOT NULL,
  h BINARY(16) NOT NULL,
  parent_id BIGINT UNSIGNED NULL,
  UNIQUE KEY uq_dirs_h (h),
  KEY ix_dirs_parent (parent_id),
  KEY ix_dirs_path (path(255))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS p5_dirs (
  client VARCHAR(64) NOT NULL,
  eid BIGINT UNSIGNED NOT NULL,
  dir_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (client, eid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS p5_files (
  client VARCHAR(64) NOT NULL,
  eid BIGINT UNSIGNED NOT NULL,
  btime INT UNSIGNED NOT NULL,
  pid BIGINT UNSIGNED NOT NULL,
  name_id BIGINT UNSIGNED NOT NULL,
  dir_id BIGINT UNSIGNED NOT NULL,
  dtime INT UNSIGNED NOT NULL,
  mtime BIGINT NOT NULL,
  size BIGINT UNSIGNED NOT NULL,
  type TINYINT NOT NULL,
  PRIMARY KEY (client, eid, btime),
  KEY ix_p5_files_name (name_id),
  KEY ix_p5_files_dir (dir_id),
  KEY ix_p5_files_bt (client, btime)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS index_state (
  source VARCHAR(32) NOT NULL,
  client VARCHAR(64) NOT NULL,
  last_btime BIGINT NOT NULL DEFAULT 0,
  last_id BIGINT NOT NULL DEFAULT 0,
  \`rows\` BIGINT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (source, client)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

/**
 * Columns and indexes added after the first release. `catalog_init` (and so `catalog_migrate`, `viewer_deploy`) adds what is
 * missing, idempotently (information_schema check; MySQL has no ADD COLUMN IF NOT EXISTS). Fresh databases get them from the
 * CREATE TABLE statements above and in catalog.ts.
 */
export interface SchemaMigration {
  table: string;
  /** column or index name */
  name: string;
  kind: "column" | "index";
  ddl: string;
}
export const SCHEMA_MIGRATIONS: SchemaMigration[] = [
  { table: "tars", name: "kind", kind: "column", ddl: "ADD COLUMN kind VARCHAR(8) NULL" },
  { table: "tars", name: "unit", kind: "column", ddl: "ADD COLUMN unit VARCHAR(190) NULL" },
  { table: "tars", name: "packed_at", kind: "column", ddl: "ADD COLUMN packed_at DATETIME NULL" },
  { table: "tars", name: "superseded", kind: "column", ddl: "ADD COLUMN superseded DATETIME NULL" },
  { table: "tars", name: "ix_tars_set_packed", kind: "index", ddl: "ADD KEY ix_tars_set_packed (set_id, packed_at)" },
  { table: "entries", name: "dir_id", kind: "column", ddl: "ADD COLUMN dir_id BIGINT UNSIGNED NULL" },
  { table: "entries", name: "deleted", kind: "column", ddl: "ADD COLUMN deleted TINYINT NOT NULL DEFAULT 0" },
  { table: "entries", name: "ix_entries_dir", kind: "index", ddl: "ADD KEY ix_entries_dir (set_id, dir_id, basename(100))" },
  { table: "dirs", name: "parent_id", kind: "column", ddl: "ADD COLUMN parent_id BIGINT UNSIGNED NULL" },
  { table: "dirs", name: "ix_dirs_parent", kind: "index", ddl: "ADD KEY ix_dirs_parent (parent_id)" },
  { table: "dirs", name: "ix_dirs_path", kind: "index", ddl: "ADD KEY ix_dirs_path (path(255))" },
  { table: "p5_files", name: "ix_p5_files_bt", kind: "index", ddl: "ADD KEY ix_p5_files_bt (client, btime)" },
];

/** SQL: parent directory path of column expression `p` ('' for relative top level, '/' for absolute top level, NULL for the roots '' and '/'). */
export const parentPathSql = (p: string): string =>
  `IF(${p} IN ('','/'), NULL, IF(CHAR_LENGTH(${p})-CHAR_LENGTH(SUBSTRING_INDEX(${p},'/',-1))-1 > 0, LEFT(${p}, CHAR_LENGTH(${p})-CHAR_LENGTH(SUBSTRING_INDEX(${p},'/',-1))-1), IF(LEFT(${p},1)='/', '/', '')))`;
/** SQL: hash key of a path, the same as names.h / dirs.h. */
export const pathHashSql = (p: string): string => `UNHEX(LEFT(SHA2(${p},256),32))`;
