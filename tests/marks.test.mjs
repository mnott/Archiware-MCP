// Location markers of the restore browser (web/src/mark.ts): every place a file or folder can be restored from.
// The combination logic is pure and runs against fake inputs here; the SQL that feeds it (childTarsSql, the distinct tars per
// child folder — one query per page) runs on a fixture (private throw-away mysqld; skips when missing).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs = ["", "/opt/homebrew/opt/mysql/bin/", "/usr/local/opt/mysql/bin/", "/opt/homebrew/opt/mariadb/bin/"];
const works = (cmd, re) => { const r = spawnSync(cmd, ["--version"], { encoding: "utf8" }); return r.status === 0 && re.test(r.stdout); };
const MYSQLD = dirs.map((d) => d + "mysqld").find((c) => works(c, /Ver/));
const MYSQL = dirs.map((d) => d + "mysql").find((c) => works(c, /Ver/));
const have = Boolean(MYSQLD && MYSQL);

async function compile() {
  const out = mkdtempSync(join(tmpdir(), "awm-mk-"));
  const tsc = spawnSync("npx", ["tsc", join(root, "web/src/mark.ts"), join(root, "web/src/explore.ts"), "--outDir", out, "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--strict", "--skipLibCheck"], { encoding: "utf8", cwd: root });
  if (tsc.status !== 0) throw new Error(`cannot compile web/src: ${(tsc.stdout + tsc.stderr).slice(-400)}`);
  const mk = await import(pathToFileURL(join(out, "mark.js")).href);
  const ex = await import(pathToFileURL(join(out, "explore.js")).href);
  return { mk, ex, out };
}

const LIB = (bc) => ({ barcode: bc, label: bc, where: "library slot 3" });
const OFF = (bc) => ({ barcode: bc, label: bc, where: "not in the library" });

test("mark: file markers list every location (disk and/or tape)", async () => {
  const { mk, out } = await compile();
  try {
    assert.deepEqual(mk.fileMark(true, [LIB("BPE401"), LIB("P0007SL9")]), { text: "disk + tape (BPE401, P0007SL9)", cls: "ok", kind: "disk+tape", codes: ["BPE401", "P0007SL9"] });
    assert.deepEqual(mk.fileMark(true, [OFF("X1")]), { text: "disk + tape offline (X1)", cls: "warn", kind: "disk+tape", codes: ["X1"] });
    assert.deepEqual(mk.fileMark(true, []), { text: "disk only", cls: "warn", kind: "disk", codes: [] });
    assert.deepEqual(mk.fileMark(false, [LIB("P0007SL9")]), { text: "tape only (P0007SL9)", cls: "ok", kind: "tape", codes: ["P0007SL9"] });
    assert.deepEqual(mk.fileMark(false, [OFF("X")]), { text: "tape offline only (X)", cls: "bad", kind: "offline", codes: ["X"] });
    assert.deepEqual(mk.fileMark(false, []), { text: "no copy known", cls: "warn", kind: "none", codes: [] });
    // beyond the per-page cap: not looked up
    assert.deepEqual(mk.fileMark(true, null), { text: "disk + tape ?", cls: "warn", kind: "disk", codes: [] });
    assert.deepEqual(mk.fileMark(false, null), { text: "tape ?", cls: "warn", kind: "none", codes: [] });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("mark: folder aggregates over the tars below", async () => {
  const { mk, out } = await compile();
  try {
    assert.deepEqual(mk.folderMark([{ disk: true, taped: [LIB("A")] }, { disk: true, taped: [LIB("B")] }]), { text: "disk + tape (A, B)", cls: "ok", kind: "disk+tape", codes: ["A", "B"] });
    assert.deepEqual(mk.folderMark([{ disk: false, taped: [LIB("A")] }, { disk: false, taped: [LIB("B")] }]), { text: "tape (A, B)", cls: "ok", kind: "tape", codes: ["A", "B"] });
    // a partly disk-only child: one tar has no tape copy
    assert.deepEqual(mk.folderMark([{ disk: true, taped: [LIB("A")] }, { disk: true, taped: [] }]), { text: "partly disk only (1 of 2 tar(s) not on tape)", cls: "warn", kind: "disk+tape", codes: ["A"] });
    assert.deepEqual(mk.folderMark([{ disk: true, taped: [] }, { disk: true, taped: [] }]), { text: "disk only", cls: "warn", kind: "disk", codes: [] });
    // partly offline: one tar lives only on a tape that is not in the library
    assert.equal(mk.folderMark([{ disk: false, taped: [LIB("A")] }, { disk: false, taped: [OFF("B")] }]).text, "partly offline (1 of 2 tar(s) only on offline tape)");
    assert.equal(mk.folderMark([{ disk: false, taped: [OFF("B")] }]).kind, "offline");
    // not computed beyond the cap -> "?"
    assert.equal(mk.folderMark([{ disk: true, taped: null }]).text, "? (1 tape lookup(s) skipped)");
    assert.equal(mk.folderMark([]).kind, "none");
    // P5 folders are tape-only by nature
    assert.deepEqual(mk.p5FolderMark([]), { text: "tape (P5)", cls: "ok", kind: "tape", codes: [] });
    assert.deepEqual(mk.p5FolderMark([LIB("V1")]), { text: "tape (P5): V1", cls: "ok", kind: "tape", codes: ["V1"] });
    assert.equal(mk.p5FolderMark([OFF("V2")]).kind, "offline");
    // restore hint of a folder: disk tars vs the tape volumes to load
    const h = mk.folderRestoreHint([{ name: "base.tar", files: 10, disk: true }, { name: "diff.tar", files: 2, disk: false, taped: [LIB("T9"), OFF("T8")] }]);
    assert.equal(h, "1 tar(s) on disk (10 file(s)); diff.tar: tape T9, T8; tape(s) to load: T9");
    assert.equal(mk.folderRestoreHint([{ name: "b.tar", files: 3, disk: true }]), "1 tar(s) on disk (3 file(s)); no tape needed");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// ---- the SQL of childTarsSql against a fixture (same private-server harness as tests/explore.test.mjs)
const skipMsg = have ? false : "no usable mysqld/mysql found";

async function startMysqld(db) {
  const dir = mkdtempSync("/tmp/awm-");
  const data = join(dir, "data");
  const socket = join(dir, "s.sock");
  const fail = (msg) => { rmSync(dir, { recursive: true, force: true }); throw new Error(msg); };
  if (join(dir, "data", "mysql.sock").length > 100) fail("socket path too long");
  const init = spawnSync(MYSQLD, ["--no-defaults", "--initialize-insecure", `--datadir=${data}`, `--log-error=${join(dir, "init.log")}`], { encoding: "utf8" });
  if (init.status !== 0) fail(`mysqld init failed (exit ${init.status})`);
  const proc = spawn(MYSQLD, ["--no-defaults", `--datadir=${data}`, `--socket=${socket}`, "--skip-networking", `--pid-file=${join(dir, "p.pid")}`, `--log-error=${join(dir, "err.log")}`, "--innodb-buffer-pool-size=128M", "--innodb-flush-log-at-trx-commit=0", "--skip-log-bin"], { stdio: ["ignore", "ignore", "pipe"] });
  let exited = null;
  proc.on("exit", (c) => (exited = c));
  const cli = (args, input) => spawnSync(MYSQL, ["--no-defaults", "-S", socket, "-uroot", "--default-character-set=utf8mb4", ...args], { input, encoding: "utf8", maxBuffer: 1 << 28 });
  for (let i = 0; i < 120; i++) {
    if (exited !== null) fail(`mysqld exited (${exited})`);
    if (cli(["-e", "select 1"]).status === 0) break;
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) { proc.kill("SIGKILL"); fail("mysqld did not start within 60 s"); }
  }
  cli(["-e", `CREATE DATABASE ${db} CHARACTER SET utf8mb4`]);
  const query = async (sqlText, params = []) => {
    let i = 0;
    const text = sqlText.replace(/\?/g, () => {
      const v = params[i++];
      return v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
    });
    const r = cli(["-B", db], `SET time_zone='+00:00';\n${text}`);
    if (r.status !== 0) throw new Error(`SQL failed: ${r.stderr.split("\n")[0]}\n${text.slice(0, 300)}`);
    const lines = r.stdout.replace(/\n$/, "").split("\n").filter((l) => l !== "");
    if (lines.length === 0) return [];
    const cols = lines[0].split("\t");
    return lines.slice(1).map((l) => Object.fromEntries(l.split("\t").map((v, k) => [cols[k], v === "NULL" ? null : v])));
  };
  return { query, stop: () => new Promise((res) => { proc.kill("SIGTERM"); const t = setTimeout(() => proc.kill("SIGKILL"), 20000); proc.on("exit", () => { clearTimeout(t); rmSync(dir, { recursive: true, force: true }); res(); }); }) };
}

const U = (s) => Math.floor(Date.parse(`${s}Z`) / 1000);
const D = (s) => `${s}:00`.replace("T", " ");

test("explore: childTarsSql maps child folders to the distinct tars of the visible entries below", { skip: skipMsg }, async (t) => {
  let out, ex, SCHEMA, srv;
  try {
    ({ ex, out } = await compile());
    ({ SCHEMA } = await import(pathToFileURL(join(root, "dist/catalog.js")).href));
    srv = await startMysqld("archive_catalog");
  } catch (e) {
    if (out) rmSync(out, { recursive: true, force: true });
    t.diagnostic(String(e && e.message ? e.message : e));
    t.skip(`environment: ${String(e && e.message ? e.message : e).split("\n")[0].slice(0, 200)}`);
    return;
  }
  const { query } = srv;
  try {
    for (const s of SCHEMA) await query(s);
    const dirs = new Map();
    const dir = async (path, parent) => {
      if (dirs.has(path)) return dirs.get(path);
      await query("INSERT INTO dirs(path,h,parent_id) VALUES (?, UNHEX(LEFT(SHA2(?,256),32)), ?)", [path, path, parent === null ? null : dirs.get(parent)]);
      dirs.set(path, Number((await query("SELECT id FROM dirs WHERE path=?", [path]))[0].id));
      return dirs.get(path);
    };
    const chain = async (path, rootPath) => {
      let acc = rootPath;
      await dir(rootPath, null);
      for (const part of path.split("/").filter(Boolean)) {
        const next = acc === "/" ? `/${part}` : acc === "" ? part : `${acc}/${part}`;
        await dir(next, acc);
        acc = next;
      }
    };
    for (const d of ["Data/a/deep", "Data/b", "Data/c"]) await chain(d, "");
    await query("INSERT INTO sets(name, source_root, pack_root, status) VALUES ('s1','r','/srv/out','packed')");
    const sid = Number((await query("SELECT id FROM sets"))[0].id);
    const tar = async (name, at, sup) => {
      await query("INSERT INTO tars(set_id,name,path,bytes,files,kind,unit,packed_at,superseded) VALUES (?, ?, ?, 1, 1, 'diff', 'Data', ?, ?)", [sid, name, `/srv/out/${name}`, D(at), sup ? D(sup) : null]);
      return Number((await query("SELECT id FROM tars WHERE name=?", [name]))[0].id);
    };
    const ent = async (tid, path, size, deleted = 0) => {
      const d = path.slice(0, path.lastIndexOf("/"));
      await query("INSERT INTO entries(set_id,tar_id,path,basename,size,mtime,dir_id,deleted) VALUES (?, ?, ?, ?, ?, FROM_UNIXTIME(1767225600), ?, ?)", [sid, tid, path, path.slice(path.lastIndexOf("/") + 1), size, dirs.get(d), deleted]);
    };
    const t1 = await tar("t1", "2026-01-01T03:00", null);
    const t2 = await tar("t2", "2026-01-05T03:00", null); // newer copy of a/deep/f.txt -> a's winner is t2
    await ent(t1, "Data/a/deep/f.txt", 10);
    await ent(t2, "Data/a/deep/f.txt", 11);
    await ent(t1, "Data/b/old.txt", 5);
    await ent(t2, "Data/b/old.txt", 5, 1); // deleted: folder b has no visible entry -> no rows for b
    await ent(t2, "Data/c/new.txt", 7);
    const childIds = [dirs.get("Data/a"), dirs.get("Data/b"), dirs.get("Data/c")];
    const at = U("2026-02-01T00:00:00");
    const q = ex.winnerTarsSql(sid, at);
    const winners = (await query(q.sql, q.params)).map((r) => ({ dir_id: Number(r.dir_id), tid: Number(r.tid) }));
    const g = ex.childTars(await ex.rollupToChildren(query, winners, childIds));
    // a: only the winning tar t2 (newest-wins hides t1's copy); deep below a rolls up to a
    assert.deepEqual([...g.get(dirs.get("Data/a")).tarIds].sort(), [t2]);
    // b: no visible entry (deleted in the newer tar) -> no group
    assert.equal(g.has(dirs.get("Data/b")), false);
    assert.deepEqual(g.get(dirs.get("Data/c")).tarIds, [t2]);
    // as of 2026-01-03 only t1 was packed: a and b carry t1, c nothing
    const q2 = ex.winnerTarsSql(sid, U("2026-01-03T00:00:00"));
    const w2 = (await query(q2.sql, q2.params)).map((r) => ({ dir_id: Number(r.dir_id), tid: Number(r.tid) }));
    const g2 = ex.childTars(await ex.rollupToChildren(query, w2, childIds));
    assert.deepEqual(g2.get(dirs.get("Data/a")).tarIds, [t1]);
    assert.deepEqual(g2.get(dirs.get("Data/b")).tarIds, [t1]);
    assert.equal(g2.has(dirs.get("Data/c")), false);
  } finally {
    await srv.stop();
    rmSync(out, { recursive: true, force: true });
  }
});
