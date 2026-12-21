/**
 * Logical views for the /explore page: one folder tree over several backup sources ("members": a P5 client and/or a mac-pack set),
 * shown as of a point in time. All logic and SQL live here; no imports, so the web server and the tests run the same code.
 * The database is reached through `Query` only (rows as objects, mysql2 style, `?` placeholders).
 *
 * Tables (see src/indexschema.ts, SCHEMA in src/catalog.ts):
 *   dirs(id,path,h,parent_id)   P5 paths absolute ('/Volumes/Data', root '/'); set paths relative ('Data/x', root '')
 *   p5_files(client,eid,btime,pid,name_id,dir_id,dtime,mtime,size,type)   one row per version; type 1 = directory row (ignored)
 *   tars(... kind, packed_at, superseded)  entries(... dir_id, deleted)
 *
 * P5 dtime (written by index_sync, src/indexsync.ts: "dtime<2147483647" means ended): 2147483647 = the version is still live
 * (not ended); 0 is treated as live too. Any other value is the unix time at which the version ended (file deleted or replaced).
 * Time `at` is unix seconds everywhere; null = latest = now.
 *
 * As-of rule:
 *   P5 row visible  iff btime <= at AND (dtime = 0 OR dtime > at) AND type <> 1
 *   set entry visible iff its tar has packed_at <= at AND (superseded IS NULL OR superseded > at)
 *   inside one member the newest version of a name wins (P5: btime; set: tar packed_at, ties larger tar id); a winner with
 *   deleted=1 hides the name; across members the newest backup time wins (ties: first member of the view).
 *   Folders exist only when a visible file lies in them or below them.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Query = (sql: string, params: unknown[]) => Promise<any[]>;

export type Member = { source: "p5"; client: string; prefix: string } | { source: "set"; set: string; prefix: string };
/** `prefix` = the member-side directory that corresponds to the view's root; stripped to get the view path. */
export interface View {
  name: string;
  members: Member[];
}

export type FileSource = { kind: "p5"; client: string; btime: number; pid: number; path: string } | { kind: "set"; set: string; tarId: number; tarName: string; tarPath: string; path: string };
export interface ViewFile {
  name: string;
  /** path inside the view ("a/b/name") */
  path: string;
  size: number;
  /** unix seconds, 0 = unknown */
  mtime: number;
  /** unix seconds of the backup (P5 btime / tar packed_at) */
  backupTime: number;
  source: FileSource;
}
export interface Listing {
  folders: { name: string }[];
  files: ViewFile[];
  /** more than MAX_ENTRIES entries; the listing is cut */
  truncated: boolean;
}

export const MAX_ENTRIES = 2000;
export const MAX_SEARCH = 200;
const MAX_ROWS = 20000;
const CHUNK = 1000;

// ------------------------------------------------------------------ paths

/** Normalise a path to no trailing slash; "/" stays "/", "" stays "". */
const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") || "/" : p);
/** Member directory of view directory `viewDir` (view paths are relative, "" = view root): join(prefix, viewDir). */
export function memberDir(prefix: string, viewDir: string): string {
  const p = trimSlash(prefix);
  const v = viewDir.replace(/^\/+|\/+$/g, "");
  if (!v) return p;
  return p === "" ? v : p === "/" ? `/${v}` : `${p}/${v}`;
}
/** View path of a member path (inverse of memberDir). */
export function viewPath(prefix: string, memberPath: string): string {
  const p = trimSlash(prefix);
  const rest = p === "" || p === "/" ? memberPath : memberPath.slice(p.length);
  return rest.replace(/^\/+/, "");
}
const baseOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const escLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);
/** glob (* ?) anchored; no wildcard = the literal text (same as the file search). Substring search is `*name*`. */
const likeOf = (p: string): string => escLike(p).replace(/\*/g, "%").replace(/\?/g, "_");
const marks = (n: number): string => Array(n).fill("?").join(",");
const num = (v: unknown): number => Number(v ?? 0);

const HASH = "UNHEX(LEFT(SHA2(?,256),32))";
const TAR_VIS = (t: string) => `${t}.packed_at<=FROM_UNIXTIME(?) AND (${t}.superseded IS NULL OR ${t}.superseded>FROM_UNIXTIME(?))`;
const P5_VIS = (f: string) => `${f}.type<>1 AND ${f}.btime<=? AND (${f}.dtime=0 OR ${f}.dtime>?)`;
/** entry e is the winner of its name: visible tar, not deleted, and no newer visible version of the same name in the same directory */
const SET_WINNER = `e.deleted=0 AND ${TAR_VIS("t")} AND NOT EXISTS (SELECT 1 FROM entries e2 JOIN tars t2 ON t2.id=e2.tar_id WHERE e2.set_id=e.set_id AND e2.dir_id=e.dir_id AND e2.basename=e.basename AND ${TAR_VIS("t2")} AND (t2.packed_at>t.packed_at OR (t2.packed_at=t.packed_at AND t2.id>t.id)))`;

const nowS = (): number => Math.floor(Date.now() / 1000);

export async function dirId(query: Query, path: string): Promise<number | null> {
  const r = await query(`SELECT id FROM dirs WHERE h=${HASH}`, [path]);
  return r.length ? num(r[0].id) : null;
}
async function setId(query: Query, set: string): Promise<number | null> {
  const r = await query("SELECT id FROM sets WHERE name=?", [set]);
  return r.length ? num(r[0].id) : null;
}

// ------------------------------------------------------------------ backup points

/** Backup times of the view, newest first, distinct: P5 btimes of its clients (<=300 each) and tar packed_at of its sets. "latest" is not in the list (= no `at`). */
export async function backupPoints(query: Query, view: View): Promise<number[]> {
  const all = new Set<number>();
  for (const m of view.members) {
    // skip scan: MariaDB has no loose index scan (and a recursive CTE with a correlated step is planned as a scan of the whole client),
    // so step through ix_p5_files_bt (client, btime) with one MAX seek per distinct btime, at most 300 steps
    if (m.source === "p5") {
      let cur: number | null = null;
      for (let i = 0; i < 300; i++) {
        const r = cur === null ? await query("SELECT MAX(btime) AS bt FROM p5_files WHERE client=?", [m.client]) : await query("SELECT MAX(btime) AS bt FROM p5_files WHERE client=? AND btime<?", [m.client, cur]);
        if (!r.length || r[0].bt === null || r[0].bt === undefined) break;
        cur = num(r[0].bt);
        all.add(cur);
      }
    } else for (const r of await query("SELECT DISTINCT UNIX_TIMESTAMP(t.packed_at) AS bt FROM tars t JOIN sets s ON s.id=t.set_id WHERE s.name=? AND t.packed_at IS NOT NULL ORDER BY bt DESC LIMIT 300", [m.set])) all.add(num(r.bt));
  }
  return [...all].sort((a, b) => b - a);
}

// ------------------------------------------------------------------ one member, one directory

interface Raw extends ViewFile {
  deleted: boolean;
  tie: number;
}
/** newest version per name wins (backupTime, then tie); deleted winners hide the name */
function pickWinners(rows: Raw[]): Map<string, ViewFile> {
  const best = new Map<string, Raw>();
  for (const r of rows) {
    const b = best.get(r.name);
    if (!b || r.backupTime > b.backupTime || (r.backupTime === b.backupTime && r.tie > b.tie)) best.set(r.name, r);
  }
  const out = new Map<string, ViewFile>();
  for (const [k, r] of best) if (!r.deleted) out.set(k, { name: r.name, path: r.path, size: r.size, mtime: r.mtime, backupTime: r.backupTime, source: r.source });
  return out;
}

async function memberFiles(query: Query, m: Member, mdir: number, mpath: string, viewDir: string, at: number): Promise<Map<string, ViewFile>> {
  const vp = (name: string) => (viewDir ? `${viewDir}/${name}` : name);
  if (m.source === "p5") {
    const rows = await query(`SELECT f.btime, f.pid, f.mtime, f.size, n.name FROM p5_files f JOIN names n ON n.id=f.name_id WHERE f.client=? AND f.dir_id=? AND ${P5_VIS("f")} LIMIT ${MAX_ROWS}`, [m.client, mdir, at, at]);
    return pickWinners(
      rows.map((r) => ({ name: String(r.name), path: vp(String(r.name)), size: num(r.size), mtime: num(r.mtime), backupTime: num(r.btime), deleted: false, tie: 0, source: { kind: "p5" as const, client: m.client, btime: num(r.btime), pid: num(r.pid), path: `${mpath === "/" ? "" : mpath}/${r.name}` } })),
    );
  }
  const sid = await setId(query, m.set);
  if (sid === null) return new Map();
  const rows = await query(`SELECT e.basename, e.path, e.size, UNIX_TIMESTAMP(e.mtime) AS mt, e.deleted, t.id AS tid, t.name AS tname, t.path AS tpath, UNIX_TIMESTAMP(t.packed_at) AS pk FROM entries e JOIN tars t ON t.id=e.tar_id WHERE e.set_id=? AND e.dir_id=? AND ${TAR_VIS("t")} LIMIT ${MAX_ROWS}`, [sid, mdir, at, at]);
  return pickWinners(
    rows.map((r) => ({ name: String(r.basename), path: vp(String(r.basename)), size: num(r.size), mtime: num(r.mt), backupTime: num(r.pk), deleted: num(r.deleted) !== 0, tie: num(r.tid), source: { kind: "set" as const, set: m.set, tarId: num(r.tid), tarName: String(r.tname), tarPath: String(r.tpath), path: String(r.path) } })),
  );
}

/** Child folder names of member directory `mdir` that hold a visible file directly or below, up to `limit`, sorted by name. */
async function memberFolders(query: Query, m: Member, mdir: number, at: number, limit: number, desc = false): Promise<string[]> {
  const kids = (await query("SELECT id, path FROM dirs WHERE parent_id=? AND id<>?", [mdir, mdir])).map((r) => ({ id: num(r.id), name: baseOf(String(r.path)) })).sort((a, b) => (desc ? byName(b, a) : byName(a, b)));
  const sid = m.source === "set" ? await setId(query, m.set) : null;
  if (m.source === "set" && sid === null) return [];
  // [ids that have a visible file directly], [... or below]
  const direct = m.source === "p5"
    ? (ids: number[]) => query(`SELECT c.id FROM dirs c WHERE c.id IN (${marks(ids.length)}) AND EXISTS (SELECT 1 FROM p5_files f WHERE f.client=? AND f.dir_id=c.id AND ${P5_VIS("f")})`, [...ids, m.client, at, at])
    : (ids: number[]) => query(`SELECT c.id FROM dirs c WHERE c.id IN (${marks(ids.length)}) AND EXISTS (SELECT 1 FROM entries e JOIN tars t ON t.id=e.tar_id WHERE e.set_id=? AND e.dir_id=c.id AND ${SET_WINNER})`, [...ids, sid, at, at, at, at]);
  // folder presence table (dir_presence): one indexed lookup; no rows for this member = not built yet, fall back to the subtree scan
  const src = m.source === "p5" ? `p5:${m.client}` : `set:${sid}`;
  let presence = false;
  try {
    presence = (await query("SELECT 1 AS x FROM dir_presence WHERE src=? LIMIT 1", [src])).length > 0;
  } catch {
    presence = false;
  }
  const below = (ids: number[]) => {
    const range = `d.path>=c.path AND d.path<CONCAT(c.path,'0') AND (d.path=c.path OR d.path LIKE CONCAT(REPLACE(REPLACE(REPLACE(c.path,'\\\\','\\\\\\\\'),'%','\\\\%'),'_','\\\\_'),'/%'))`;
    return m.source === "p5"
      ? query(`SELECT c.id FROM dirs c WHERE c.id IN (${marks(ids.length)}) AND EXISTS (SELECT 1 FROM dirs d JOIN p5_files f ON f.dir_id=d.id WHERE ${range} AND f.client=? AND ${P5_VIS("f")} LIMIT 1)`, [...ids, m.client, at, at])
      : query(`SELECT c.id FROM dirs c WHERE c.id IN (${marks(ids.length)}) AND EXISTS (SELECT 1 FROM dirs d JOIN entries e ON e.dir_id=d.id JOIN tars t ON t.id=e.tar_id WHERE ${range} AND e.set_id=? AND ${SET_WINNER} LIMIT 1)`, [...ids, sid, at, at, at, at]);
  };
  const out: string[] = [];
  for (let i = 0; i < kids.length && out.length < limit; i += CHUNK) {
    const chunk = kids.slice(i, i + CHUNK);
    const ids = chunk.map((k) => k.id);
    let have: Set<number>;
    if (presence) have = new Set((await query(`SELECT dir_id FROM dir_presence WHERE src=? AND dir_id IN (${marks(ids.length)}) AND first_at<=? AND (last_at IS NULL OR last_at>?)`, [src, ...ids, at, at])).map((r) => num(r.dir_id)));
    else {
      have = new Set((await direct(ids)).map((r) => num(r.id)));
      const rest = ids.filter((id) => !have.has(id));
      if (rest.length) for (const r of await below(rest)) have.add(num(r.id));
    }
    for (const k of chunk) if (have.has(k.id)) out.push(k.name);
  }
  return out;
}

// ------------------------------------------------------------------ listing

const byName = (a: { name: string }, b: { name: string }): number => {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/**
 * The folder `viewDir` ("" = root) of `view` as of `at` (unix seconds, null = latest): folders first, then files, both by name
 * (case-insensitive); at most MAX_ENTRIES entries in all, `truncated` says when cut.
 */
export async function listDir(query: Query, view: View, at: number | null, viewDir: string): Promise<Listing> {
  const t = at ?? nowS();
  const dir = viewDir.replace(/^\/+|\/+$/g, "");
  const files = new Map<string, ViewFile>();
  const folders = new Set<string>();
  for (const m of view.members) {
    const mpath = memberDir(m.prefix, dir);
    const id = await dirId(query, mpath);
    if (id === null) continue;
    for (const [name, f] of await memberFiles(query, m, id, mpath, dir, t)) {
      const cur = files.get(name);
      if (!cur || f.backupTime > cur.backupTime) files.set(name, f);
    }
    for (const n of await memberFolders(query, m, id, t, MAX_ENTRIES + 1)) folders.add(n);
  }
  const fo = [...folders].map((name) => ({ name })).sort(byName);
  const fi = [...files.values()].sort(byName);
  const truncated = fo.length + fi.length > MAX_ENTRIES;
  const foCut = fo.slice(0, MAX_ENTRIES);
  return { folders: foCut, files: fi.slice(0, MAX_ENTRIES - foCut.length), truncated };
}

// ------------------------------------------------------------------ search

/**
 * Search file names inside the view as of `at`: no wildcard = exact name, `*` and `?` = glob (`*part*` for a substring); a part
 * before the last `/` is ignored. Newest version per view path wins (deleted winners hide it). At most `limit` (<= MAX_SEARCH) results sorted by view path.
 */
export async function searchView(query: Query, view: View, at: number | null, pattern: string, limit = MAX_SEARCH): Promise<{ files: ViewFile[]; truncated: boolean }> {
  const t = at ?? nowS();
  const lim = Math.min(limit, MAX_SEARCH);
  const base = baseOf(pattern.trim());
  if (!base) return { files: [], truncated: false };
  const glob = /[*?]/.test(base);
  const best = new Map<string, ViewFile>();
  const offer = (f: ViewFile) => {
    const cur = best.get(f.path);
    if (!cur || f.backupTime > cur.backupTime) best.set(f.path, f);
  };
  for (const m of view.members) {
    const pre = trimSlash(m.prefix);
    const under = pre === "" || pre === "/" ? null : pre;
    if (m.source === "p5") {
      const ids = (await query(glob ? "SELECT id FROM names WHERE name LIKE ? LIMIT 5000" : `SELECT id FROM names WHERE h=${HASH} LIMIT 5000`, [glob ? likeOf(base) : base])).map((r) => num(r.id));
      if (!ids.length) continue;
      const rows = await query(
        `SELECT f.btime, f.pid, f.mtime, f.size, n.name, d.path AS dpath FROM p5_files f JOIN names n ON n.id=f.name_id JOIN dirs d ON d.id=f.dir_id WHERE f.client=? AND f.name_id IN (${marks(ids.length)}) AND ${P5_VIS("f")}${under ? " AND (d.path=? OR d.path LIKE ?)" : ""} LIMIT ${MAX_ROWS}`,
        [m.client, ...ids, t, t, ...(under ? [under, `${escLike(under)}/%`] : [])],
      );
      const raws: Raw[] = rows.map((r) => {
        const full = `${String(r.dpath) === "/" ? "" : r.dpath}/${r.name}`;
        return { name: String(r.name), path: viewPath(m.prefix, full), size: num(r.size), mtime: num(r.mtime), backupTime: num(r.btime), deleted: false, tie: 0, source: { kind: "p5" as const, client: m.client, btime: num(r.btime), pid: num(r.pid), path: full } };
      });
      groupWinners(raws).forEach(offer);
    } else {
      const sid = await setId(query, m.set);
      if (sid === null) continue;
      const rows = await query(
        `SELECT e.basename, e.path, e.size, UNIX_TIMESTAMP(e.mtime) AS mt, e.deleted, t.id AS tid, t.name AS tname, t.path AS tpath, UNIX_TIMESTAMP(t.packed_at) AS pk FROM entries e JOIN tars t ON t.id=e.tar_id WHERE e.set_id=? AND e.basename LIKE ? AND ${TAR_VIS("t")}${under ? " AND e.path LIKE ?" : ""} LIMIT ${MAX_ROWS}`,
        [sid, likeOf(base), t, t, ...(under ? [`${escLike(under)}/%`] : [])],
      );
      const raws: Raw[] = rows.map((r) => ({ name: String(r.basename), path: viewPath(m.prefix, String(r.path)), size: num(r.size), mtime: num(r.mt), backupTime: num(r.pk), deleted: num(r.deleted) !== 0, tie: num(r.tid), source: { kind: "set" as const, set: m.set, tarId: num(r.tid), tarName: String(r.tname), tarPath: String(r.tpath), path: String(r.path) } }));
      groupWinners(raws).forEach(offer);
    }
  }
  const all = [...best.values()].sort((a, b) => (a.path.toLowerCase() < b.path.toLowerCase() ? -1 : a.path.toLowerCase() > b.path.toLowerCase() ? 1 : 0));
  return { files: all.slice(0, lim), truncated: all.length > lim };
}

/** pickWinners keyed by view path (rows of different directories) */
function groupWinners(rows: Raw[]): ViewFile[] {
  const byPath = new Map<string, Raw[]>();
  for (const r of rows) byPath.set(r.path, [...(byPath.get(r.path) ?? []), r]);
  const out: ViewFile[] = [];
  for (const g of byPath.values()) out.push(...pickWinners(g.map((r) => ({ ...r, name: r.path })) ).values());
  return out.map((f) => ({ ...f, name: baseOf(f.path) }));
}

// ------------------------------------------------------------------ paged listing (restore browser)

export type SortKey = "name" | "size" | "mtime";
export interface PageOpts {
  sort: SortKey;
  desc: boolean;
  offset: number;
  limit: number;
}
export interface Page {
  folders: { name: string }[];
  files: ViewFile[];
  /** at least one more entry after this page */
  hasNext: boolean;
}

const FILE_COLS = "name,size,mtime,bt,midx,pid,eid,tid";

/**
 * SQL of the visible files of directory `dirIds[i]` of every member (newest version per name inside a member, deleted winners hidden),
 * then the newest across members (ties: first member). One row per name; optional `nameEq` restricts to one file name.
 */
function filesSql(view: View, dirIds: (number | null)[], sids: (number | null)[], at: number, nameEq?: string): { sql: string; params: unknown[] } | null {
  const parts: string[] = [];
  const params: unknown[] = [];
  view.members.forEach((m, i) => {
    const id = dirIds[i];
    if (id === null) return;
    if (m.source === "p5") {
      parts.push(`SELECT ${FILE_COLS} FROM (SELECT n.name AS name, f.size AS size, f.mtime AS mtime, f.btime AS bt, ${i} AS midx, f.pid AS pid, 0 AS eid, 0 AS tid, 0 AS del, ROW_NUMBER() OVER (PARTITION BY f.name_id ORDER BY f.btime DESC, f.pid DESC) AS rn FROM p5_files f JOIN names n ON n.id=f.name_id WHERE f.client=? AND f.dir_id=? AND ${P5_VIS("f")}${nameEq === undefined ? "" : " AND n.name=?"}) x WHERE rn=1 AND del=0`);
      params.push(m.client, id, at, at);
      if (nameEq !== undefined) params.push(nameEq);
    } else {
      const sid = sids[i];
      if (sid === null) return;
      parts.push(`SELECT ${FILE_COLS} FROM (SELECT e.basename AS name, e.size AS size, COALESCE(UNIX_TIMESTAMP(e.mtime),0) AS mtime, UNIX_TIMESTAMP(t.packed_at) AS bt, ${i} AS midx, 0 AS pid, e.id AS eid, t.id AS tid, e.deleted AS del, ROW_NUMBER() OVER (PARTITION BY e.basename ORDER BY t.packed_at DESC, t.id DESC) AS rn FROM entries e JOIN tars t ON t.id=e.tar_id WHERE e.set_id=? AND e.dir_id=? AND ${TAR_VIS("t")}${nameEq === undefined ? "" : " AND e.basename=?"}) x WHERE rn=1 AND del=0`);
      params.push(sid, id, at, at);
      if (nameEq !== undefined) params.push(nameEq);
    }
  });
  if (!parts.length) return null;
  if (parts.length === 1) return { sql: parts[0], params };
  return { sql: `SELECT ${FILE_COLS} FROM (SELECT u.*, ROW_NUMBER() OVER (PARTITION BY u.name ORDER BY u.bt DESC, u.midx ASC) AS r2 FROM (${parts.join(" UNION ALL ")}) u) w WHERE r2=1`, params };
}

function rowToFile(view: View, mpaths: string[], viewDir: string, r: Record<string, unknown>): ViewFile {
  const m = view.members[num(r.midx)];
  const name = String(r.name);
  const path = viewDir ? `${viewDir}/${name}` : name;
  const base = { name, path, size: num(r.size), mtime: num(r.mtime), backupTime: num(r.bt) };
  if (m.source === "p5") {
    const mp = mpaths[num(r.midx)];
    return { ...base, source: { kind: "p5", client: m.client, btime: num(r.bt), pid: num(r.pid), path: `${mp === "/" ? "" : mp}/${name}` } };
  }
  return { ...base, source: { kind: "set", set: m.set, tarId: num(r.tid), tarName: String(r.tname), tarPath: String(r.tpath), path: String(r.epath) } };
}

/** the wide columns (tar name/path, entry path) of the rows of one page, fetched by id after sorting and cutting (the sort itself only carries the narrow columns) */
async function withDetails(query: Query, rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  const eids = rows.map((r) => num(r.eid)).filter((n) => n > 0);
  if (!eids.length) return rows;
  const d = new Map((await query(`SELECT e.id AS eid, e.path AS epath, t.name AS tname, t.path AS tpath FROM entries e JOIN tars t ON t.id=e.tar_id WHERE e.id IN (${marks(eids.length)})`, eids)).map((x) => [num(x.eid), x]));
  return rows.map((r) => ({ ...r, ...(d.get(num(r.eid)) ?? {}) }));
}

async function memberDirs(query: Query, view: View, dir: string): Promise<{ mpaths: string[]; dirIds: (number | null)[]; sids: (number | null)[] }> {
  const mpaths = view.members.map((m) => memberDir(m.prefix, dir));
  const dirIds = await Promise.all(mpaths.map((p) => dirId(query, p)));
  const sids = await Promise.all(view.members.map((m) => (m.source === "set" ? setId(query, m.set) : Promise.resolve(null))));
  return { mpaths, dirIds, sids };
}

/**
 * One page of folder `viewDir` as of `at`: folders first (by name), then files in the chosen order. Files are sorted and cut in SQL
 * (LIMIT/OFFSET); folders need only the names of the first offset+limit+1 qualifying child directories.
 */
export async function pageDir(query: Query, view: View, at: number | null, viewDir: string, o: PageOpts): Promise<Page> {
  const t = at ?? nowS();
  const dir = viewDir.replace(/^\/+|\/+$/g, "");
  const offset = Math.max(0, Math.floor(o.offset));
  const limit = Math.max(1, Math.min(1000, Math.floor(o.limit)));
  const fdesc = o.sort === "name" && o.desc;
  const { mpaths, dirIds, sids } = await memberDirs(query, view, dir);
  const names = new Set<string>();
  for (let i = 0; i < view.members.length; i++) {
    const id = dirIds[i];
    if (id === null) continue;
    for (const n of await memberFolders(query, view.members[i], id, t, offset + limit + 1, fdesc)) names.add(n);
  }
  const all = [...names].map((name) => ({ name })).sort((a, b) => (fdesc ? byName(b, a) : byName(a, b)));
  const slice = all.slice(offset, offset + limit);
  if (all.length > offset + limit) return { folders: slice, files: [], hasNext: true };
  const fs = filesSql(view, dirIds, sids, t);
  if (!fs) return { folders: slice, files: [], hasNext: false };
  const dirn = o.desc ? "DESC" : "ASC";
  const order = o.sort === "size" ? `size ${dirn}, LOWER(name) ASC` : o.sort === "mtime" ? `mtime ${dirn}, LOWER(name) ASC` : `LOWER(name) ${dirn}, name ${dirn}`;
  const want = limit - slice.length;
  const rows = await query(`${fs.sql} ORDER BY ${order} LIMIT ${want + 1} OFFSET ${Math.max(0, offset - all.length)}`, fs.params);
  return { folders: slice, files: (await withDetails(query, rows.slice(0, want))).map((r) => rowToFile(view, mpaths, dir, r)), hasNext: rows.length > want };
}

/** The file at view path `path` as of `at` (newest version, deleted hidden), or null. */
export async function statFile(query: Query, view: View, at: number | null, path: string): Promise<ViewFile | null> {
  const t = at ?? nowS();
  const p = path.replace(/^\/+|\/+$/g, "");
  const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
  const { mpaths, dirIds, sids } = await memberDirs(query, view, dir);
  const fs = filesSql(view, dirIds, sids, t, baseOf(p));
  if (!fs) return null;
  const rows = await withDetails(query, await query(`${fs.sql} LIMIT 1`, fs.params));
  return rows.length ? rowToFile(view, mpaths, dir, rows[0]) : null;
}

export interface FolderSource {
  member: Member;
  files: number;
  bytes: number;
  /** member-side path of the folder */
  memberPath: string;
  /** p5: newest backup time of the client at or before `at` */
  p5At?: number;
  /** set: tars that hold the visible files (at most 50, biggest first) */
  tars?: { id: number; name: string; path: string; files: number; bytes: number }[];
}

/** Entries (visible files, folder itself and everything below) and bytes of a folder as of `at`, per member (members are summed: overlapping members count twice). */
export async function folderSources(query: Query, view: View, at: number | null, viewDir: string): Promise<FolderSource[]> {
  const t = at ?? nowS();
  const dir = viewDir.replace(/^\/+|\/+$/g, "");
  const out: FolderSource[] = [];
  for (const m of view.members) {
    const mpath = memberDir(m.prefix, dir);
    const all = mpath === "" || mpath === "/";
    const range = all ? "1=1" : `d.path>=? AND d.path<CONCAT(?,'0') AND (d.path=? OR d.path LIKE ?)`;
    const rp = all ? [] : [mpath, mpath, mpath, `${escLike(mpath)}/%`];
    if (m.source === "p5") {
      const r = await query(`SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS s FROM (SELECT f.size AS size, ROW_NUMBER() OVER (PARTITION BY f.dir_id,f.name_id ORDER BY f.btime DESC) AS rn FROM dirs d JOIN p5_files f ON f.dir_id=d.id WHERE ${range} AND f.client=? AND ${P5_VIS("f")}) x WHERE rn=1`, [...rp, m.client, t, t]);
      const b = await query("SELECT MAX(btime) AS b FROM p5_files WHERE client=? AND btime<=?", [m.client, t]);
      out.push({ member: m, files: num(r[0]?.c), bytes: num(r[0]?.s), memberPath: mpath, p5At: num(b[0]?.b) });
    } else {
      const sid = await setId(query, m.set);
      if (sid === null) { out.push({ member: m, files: 0, bytes: 0, memberPath: mpath, tars: [] }); continue; }
      const rows = await query(`SELECT tid, tname, tpath, COUNT(*) AS c, COALESCE(SUM(size),0) AS s FROM (SELECT e.size AS size, e.deleted AS del, t.id AS tid, t.name AS tname, t.path AS tpath, ROW_NUMBER() OVER (PARTITION BY e.dir_id,e.basename ORDER BY t.packed_at DESC, t.id DESC) AS rn FROM dirs d JOIN entries e ON e.dir_id=d.id JOIN tars t ON t.id=e.tar_id WHERE ${range} AND e.set_id=? AND ${TAR_VIS("t")}) x WHERE rn=1 AND del=0 GROUP BY tid, tname, tpath ORDER BY s DESC`, [...rp, sid, t, t]);
      out.push({ member: m, files: rows.reduce((a, r) => a + num(r.c), 0), bytes: rows.reduce((a, r) => a + num(r.s), 0), memberPath: mpath, tars: rows.slice(0, 50).map((r) => ({ id: num(r.tid), name: String(r.tname), path: String(r.tpath), files: num(r.c), bytes: num(r.s) })) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ folder -> tars of the page (location markers of folder rows)

/** One (child directory, tar) pair of the rows of `childTarsSql`. */
export type ChildTarRow = { dir_id: number; tid: number };
/** The distinct tars holding the visible files below one child folder. */
export type ChildTars = { tarIds: number[]; unknown: boolean };

/**
 * The visible set entries of one page as (dir_id, tar_id) pairs of the WINNERS only (newest version per dir+basename,
 * deleted hidden). One query per page; `childTars` groups them.
 */
export function winnerTarsSql(sid: number, at: number): { sql: string; params: unknown[] } {
  return {
    sql: `SELECT x.dir_id AS dir_id, x.tid AS tid FROM (SELECT e.dir_id AS dir_id, t.id AS tid, e.deleted AS del, ROW_NUMBER() OVER (PARTITION BY e.dir_id, e.basename ORDER BY t.packed_at DESC, t.id DESC) AS rn FROM entries e JOIN tars t ON t.id=e.tar_id WHERE e.set_id=? AND ${TAR_VIS("t")}) x WHERE x.rn=1 AND x.del=0`,
    params: [sid, at, at],
  };
}

/**
 * Roll winner rows up to the child directories of the page: one query per level walks `dirs.parent_id` upwards (the same
 * scratch-table roll-up as src/presence.ts — a recursive derived table explodes combinatorially in MariaDB). Stops when no
 * row reaches a wanted child or after 24 levels; returns (child dir id, tar id) pairs.
 */
export async function rollupToChildren(query: Query, winnerRows: ChildTarRow[], childIds: number[]): Promise<ChildTarRow[]> {
  if (!winnerRows.length || !childIds.length) return [];
  const ins = (rows: ChildTarRow[]): string => rows.map((r) => `(${num(r.dir_id)},${num(r.tid)},${num(r.dir_id)})`).join(","); // anc starts at the entry's own directory
  // scratch table of the roll-up (same pattern as dir_presence_work in src/presence.ts): recreated per run, dropped at the end;
  // catalog_ro has no CREATE right, so the caller falls back to "?" markers when this fails
  await query("DROP TABLE IF EXISTS dir_roll", []);
  await query(`CREATE TABLE dir_roll (leaf BIGINT UNSIGNED NOT NULL, tid BIGINT UNSIGNED NOT NULL, anc BIGINT UNSIGNED NOT NULL, KEY ix_leaf (leaf), KEY ix_anc (anc)) ENGINE=InnoDB`, []);
  const out: ChildTarRow[] = [];
  try {
    for (let i = 0; i < winnerRows.length; i += CHUNK) {
      // values are integers from the catalogue (num()); no quoting needed, chunked to keep statements small
      const chunk = winnerRows.slice(i, i + CHUNK);
      await query(`INSERT INTO dir_roll(leaf,tid,anc) VALUES ${ins(chunk)}`, []);
    }
    const want = marks(childIds.length);
    for (let lvl = 0; lvl < 24; lvl++) {
      await query(`INSERT IGNORE INTO dir_roll(leaf,tid,anc) SELECT r.leaf, r.tid, d.parent_id FROM dir_roll r JOIN dirs d ON d.id=r.anc WHERE d.parent_id IS NOT NULL AND d.parent_id<>d.id`, []);
      const rows = (await query(`SELECT DISTINCT r.anc AS dir_id, r.tid AS tid FROM dir_roll r WHERE r.anc IN (${want})`, childIds)) as ChildTarRow[];
      out.push(...rows);
      await query(`DELETE FROM dir_roll WHERE anc IN (${want})`, childIds);
      const left = (await query("SELECT COUNT(*) AS c FROM dir_roll", []))[0];
      if (!num(left?.c)) break;
    }
  } finally {
    await query("DROP TABLE IF EXISTS dir_roll", []);
  }
  return out;
}

/** Group (child dir, tar) rows by child directory. */
export function childTars(rows: ChildTarRow[]): Map<number, ChildTars> {
  const out = new Map<number, ChildTars>();
  for (const r of rows) {
    const id = num(r.dir_id);
    const cur = out.get(id) ?? { tarIds: [] as number[], unknown: false };
    if (!cur.tarIds.includes(num(r.tid))) cur.tarIds.push(num(r.tid));
    if (cur.tarIds.length > 20) cur.unknown = true;
    out.set(id, cur);
  }
  return out;
}

/** The child directory ids of `viewDir` of every member (same directories the folder rows of pageDir show). */
export async function childDirIds(query: Query, view: View, viewDir: string): Promise<number[]> {
  const dir = viewDir.replace(/^\/+|\/+$/g, "");
  const ids: number[] = [];
  for (const m of view.members) {
    const id = await dirId(query, memberDir(m.prefix, dir));
    if (id === null) continue;
    for (const r of await query("SELECT id FROM dirs WHERE parent_id=? AND id<>?", [id, id])) ids.push(num(r.id));
  }
  return [...new Set(ids)];
}
