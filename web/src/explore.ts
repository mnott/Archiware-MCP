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

async function dirId(query: Query, path: string): Promise<number | null> {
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
    if (m.source === "p5") for (const r of await query("SELECT DISTINCT btime FROM p5_files WHERE client=? ORDER BY btime DESC LIMIT 300", [m.client])) all.add(num(r.btime));
    else for (const r of await query("SELECT DISTINCT UNIX_TIMESTAMP(t.packed_at) AS bt FROM tars t JOIN sets s ON s.id=t.set_id WHERE s.name=? AND t.packed_at IS NOT NULL ORDER BY bt DESC LIMIT 300", [m.set])) all.add(num(r.bt));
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
async function memberFolders(query: Query, m: Member, mdir: number, at: number, limit: number): Promise<string[]> {
  const kids = (await query("SELECT id, path FROM dirs WHERE parent_id=? AND id<>?", [mdir, mdir])).map((r) => ({ id: num(r.id), name: baseOf(String(r.path)) })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const sid = m.source === "set" ? await setId(query, m.set) : null;
  if (m.source === "set" && sid === null) return [];
  // [ids that have a visible file directly], [... or below]
  const direct = m.source === "p5"
    ? (ids: number[]) => query(`SELECT c.id FROM dirs c WHERE c.id IN (${marks(ids.length)}) AND EXISTS (SELECT 1 FROM p5_files f WHERE f.client=? AND f.dir_id=c.id AND ${P5_VIS("f")})`, [...ids, m.client, at, at])
    : (ids: number[]) => query(`SELECT c.id FROM dirs c WHERE c.id IN (${marks(ids.length)}) AND EXISTS (SELECT 1 FROM entries e JOIN tars t ON t.id=e.tar_id WHERE e.set_id=? AND e.dir_id=c.id AND ${SET_WINNER})`, [...ids, sid, at, at, at, at]);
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
    const have = new Set((await direct(ids)).map((r) => num(r.id)));
    const rest = ids.filter((id) => !have.has(id));
    if (rest.length) for (const r of await below(rest)) have.add(num(r.id));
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
