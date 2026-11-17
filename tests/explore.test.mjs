// as-of rule of the /explore view (web/src/explore.ts) against a private throw-away MySQL server.
// Needs mysqld and mysql on PATH and `npm run build` (schema from dist/catalog.js); skips when mysqld is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// a usable mysqld/mysql pair: PATH first, then the usual Homebrew locations; the binary must really print a server version
const dirs = ["", "/opt/homebrew/opt/mysql/bin/", "/usr/local/opt/mysql/bin/", "/opt/homebrew/opt/mariadb/bin/"];
const works = (cmd, re) => { const r = spawnSync(cmd, ["--version"], { encoding: "utf8" }); return r.status === 0 && re.test(r.stdout); };
const MYSQLD = dirs.map((d) => d + "mysqld").find((c) => works(c, /Ver/));
const MYSQL = dirs.map((d) => d + "mysql").find((c) => works(c, /Ver/));
const have = Boolean(MYSQLD && MYSQL);
const skipMsg = have ? false : "no usable mysqld/mysql found (PATH, /opt/homebrew/opt/mysql/bin); install MySQL to run this test";

async function startMysqld(db) {
  // short path: unix socket paths are limited to ~100 characters
  const dir = mkdtempSync("/tmp/awm-");
  const data = join(dir, "data");
  const socket = join(dir, "s.sock");
  const fail = (msg) => { rmSync(dir, { recursive: true, force: true }); throw new Error(msg); };
  if (join(dir, "data", "mysql.sock").length > 100) fail("socket path too long");
  const init = spawnSync(MYSQLD, ["--no-defaults", "--initialize-insecure", `--datadir=${data}`, `--log-error=${join(dir, "init.log")}`], { encoding: "utf8" });
  if (init.status !== 0) fail(`mysqld init failed (exit ${init.status}): ${init.stderr || (existsSync(join(dir, "init.log")) ? readFileSync(join(dir, "init.log"), "utf8").slice(-600) : "")}`);
  const proc = spawn(MYSQLD, ["--no-defaults", `--datadir=${data}`, `--socket=${socket}`, "--skip-networking", `--pid-file=${join(dir, "p.pid")}`, `--log-error=${join(dir, "err.log")}`, "--innodb-buffer-pool-size=128M", "--innodb-flush-log-at-trx-commit=0", "--skip-log-bin"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  let exited = null;
  proc.stderr.on("data", (d) => (stderr += d));
  proc.on("exit", (c) => (exited = c));
  proc.on("error", (e) => (exited = String(e)));
  const cli = (args, input) => spawnSync(MYSQL, ["--no-defaults", "-S", socket, "-uroot", "--default-character-set=utf8mb4", ...args], { input, encoding: "utf8", maxBuffer: 1 << 28 });
  for (let i = 0; i < 120; i++) {
    if (exited !== null) { const log = existsSync(join(dir, "err.log")) ? readFileSync(join(dir, "err.log"), "utf8").slice(-600) : ""; fail(`mysqld exited (${exited}): ${stderr.slice(-600)} ${log}`); }
    if (cli(["-e", "select 1"]).status === 0) break;
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) { proc.kill("SIGKILL"); fail(`mysqld did not start within 60 s: ${stderr.slice(-600)}`); }
  }
  cli(["-e", `CREATE DATABASE ${db} CHARACTER SET utf8mb4`]);
  /** rows as objects (header line of mysql -B); `?` placeholders are quoted here */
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
  return {
    query,
    stop: () =>
      new Promise((res) => {
        proc.kill("SIGTERM");
        const t = setTimeout(() => proc.kill("SIGKILL"), 20000);
        proc.on("exit", () => {
          clearTimeout(t);
          rmSync(dir, { recursive: true, force: true });
          res();
        });
      }),
  };
}

const U = (s) => Math.floor(Date.parse(`${s}Z`) / 1000);
const D = (s) => `${s}:00`.replace("T", " ");

test("explore: as-of listing over a P5 client and a mac-pack set", { skip: skipMsg }, async (t) => {
  // environment problems (no tsc, no build, no server) skip; only the assertions below may fail
  let out, ex, SCHEMA, srv, rp;
  try {
    out = mkdtempSync(join(tmpdir(), "awx-js-"));
    const tsc = spawnSync("npx", ["tsc", join(root, "web/src/explore.ts"), "--outDir", out, "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--strict", "--skipLibCheck"], { encoding: "utf8", cwd: root });
    if (tsc.status !== 0) throw new Error(`cannot compile web/src/explore.ts: ${(tsc.stdout + tsc.stderr).slice(-400)}`);
    ex = await import(pathToFileURL(join(out, "explore.js")).href);
    ({ SCHEMA } = await import(pathToFileURL(join(root, "dist/catalog.js")).href));
    rp = await import(pathToFileURL(join(root, "dist/presence.js")).href);
    srv = await startMysqld("archive_catalog");
  } catch (e) {
    if (out) rmSync(out, { recursive: true, force: true });
    t.diagnostic(String(e && e.message ? e.message : e));
    t.skip(`environment: ${String(e && e.message ? e.message : e).split("\n")[0].slice(0, 200)}`);
    return;
  }
  const db = "archive_catalog";
  const { query } = srv;
  try {
    for (const s of SCHEMA) await query(s);
    // ---- directories (P5 absolute, set relative), names, p5 rows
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
    await chain("/Volumes/Data/p", "/");
    await chain("/Volumes/Data/gone", "/");
    await chain("/Volumes/Data/late/deep", "/");
    for (const d of ["Data/a", "Data/b", "Data/c"]) await chain(d, "");
    const names = new Map();
    const nm = async (n) => {
      if (!names.has(n)) {
        await query("INSERT INTO names(name,h) VALUES (?, UNHEX(LEFT(SHA2(?,256),32)))", [n, n]);
        names.set(n, Number((await query("SELECT id FROM names WHERE name=?", [n]))[0].id));
      }
      return names.get(n);
    };
    const LIVE = 2147483647;
    let eid = 0;
    const p5 = async (dpath, name, btime, dtime, size) => query("INSERT INTO p5_files(client,eid,btime,pid,name_id,dir_id,dtime,mtime,size,type) VALUES ('client1', ?, ?, ?, ?, ?, ?, ?, ?, 2)", [++eid, U(btime), eid, await nm(name), dirs.get(dpath), dtime === null ? LIVE : U(dtime), U(btime), size]);
    await p5("/Volumes/Data/p", "report.txt", "2026-01-02T03:00:00", null, 100);
    await p5("/Volumes/Data/p", "old.txt", "2026-01-02T03:00:00", "2026-01-10T03:00:00", 50);
    await p5("/Volumes/Data", "shared.txt", "2026-01-02T03:00:00", null, 1);
    await p5("/Volumes/Data/gone", "deadfile.txt", "2026-01-02T03:00:00", "2026-01-04T03:00:00", 7);
    // folder visible only between 01-05 and 01-08 (a file two levels below): hidden before its first file and after it ended
    await p5("/Volumes/Data/late/deep", "tmp.txt", "2026-01-05T03:00:00", "2026-01-08T03:00:00", 9);
    await query("INSERT INTO sets(name, source_root, pack_root, status) VALUES ('data-mac','macpack:data-mac','/srv/out','packed')");
    const sid = Number((await query("SELECT id FROM sets"))[0].id);
    const tar = async (name, kind, at, sup) => {
      await query("INSERT INTO tars(set_id,name,path,bytes,files,kind,unit,packed_at,superseded) VALUES (?, ?, ?, 1, 1, ?, 'Data', ?, ?)", [sid, name, `/srv/out/${name}`, kind, D(at), sup ? D(sup) : null]);
      return Number((await query("SELECT id FROM tars WHERE name=?", [name]))[0].id);
    };
    const ent = async (tid, path, size, deleted = 0) => {
      const d = path.slice(0, path.lastIndexOf("/"));
      await query("INSERT INTO entries(set_id,tar_id,path,basename,size,mtime,dir_id,deleted) VALUES (?, ?, ?, ?, ?, FROM_UNIXTIME(1767225600), ?, ?)", [sid, tid, path, path.slice(path.lastIndexOf("/") + 1), size, dirs.get(d), deleted]);
    };
    await chain("Data", "");
    const b1 = await tar("base/Data/Data-base-20260101.tar.zst", "base", "2026-01-01T03:00", "2026-02-01T03:00");
    const d1 = await tar("diff/Data/Data-diff-20260105.tar.zst", "diff", "2026-01-05T03:00", "2026-01-08T03:00");
    const d2 = await tar("diff/Data/Data-diff-20260108.tar.zst", "diff", "2026-01-08T03:00", "2026-02-01T03:00");
    const b2 = await tar("base/Data/Data-base-20260201.tar.zst", "base", "2026-02-01T03:00", null);
    await ent(b1, "Data/a/x.txt", 10);
    await ent(b1, "Data/a/y.txt", 20);
    await ent(b1, "Data/b/z.txt", 30);
    await ent(b1, "Data/shared.txt", 2);
    await ent(d1, "Data/a/x.txt", 11);
    await ent(d1, "Data/b/z.txt", 0, 1);
    await ent(d2, "Data/a/x.txt", 12);
    await ent(b2, "Data/a/x.txt", 12);
    await ent(b2, "Data/a/y.txt", 20);
    await ent(b2, "Data/c/new.txt", 5);
    await ent(b2, "Data/shared.txt", 3);

    const view = { name: "docs", members: [{ source: "p5", client: "client1", prefix: "/Volumes" }, { source: "set", set: "data-mac", prefix: "" }] };
    const ls = async (at, d) => {
      const l = await ex.listDir(query, view, at === null ? null : U(at), d);
      return { folders: l.folders.map((f) => f.name), files: l.files.map((f) => `${f.name}:${f.size}:${f.source.kind}`) };
    };

    const asOfChecks = async () => {
      // prefix mapping: both members appear under Data/...
      assert.deepEqual((await ls("2026-01-03T00:00:00", "")).folders, ["Data"]);

      // as of 2026-01-03: base only for the set; the P5 version of shared.txt (01-02) is newer than the set's (01-01)
      assert.deepEqual(await ls("2026-01-03T00:00:00", "Data"), { folders: ["a", "b", "gone", "p"], files: ["shared.txt:1:p5"] });
      assert.deepEqual(await ls("2026-01-03T00:00:00", "Data/a"), { folders: [], files: ["x.txt:10:set", "y.txt:20:set"] });
      assert.deepEqual((await ls("2026-01-03T00:00:00", "Data/b")).files, ["z.txt:30:set"]);
      assert.deepEqual((await ls("2026-01-03T00:00:00", "Data/gone")).files, ["deadfile.txt:7:p5"]);

      // as of 2026-01-06: diff1 changed x.txt and deleted z.txt (folder b has no visible file: gone from the listing); deadfile ended 01-04
      assert.deepEqual(await ls("2026-01-06T00:00:00", "Data"), { folders: ["a", "late", "p"], files: ["shared.txt:1:p5"] });
      assert.deepEqual((await ls("2026-01-06T00:00:00", "Data/a")).files, ["x.txt:11:set", "y.txt:20:set"]);
      assert.deepEqual((await ls("2026-01-06T00:00:00", "Data/p")).files, ["old.txt:50:p5", "report.txt:100:p5"]);

      // as of 2026-01-09: diff2 supersedes diff1
      assert.deepEqual((await ls("2026-01-09T00:00:00", "Data/a")).files, ["x.txt:12:set", "y.txt:20:set"]);

      // latest: rebase base2; old.txt ended, z.txt gone, c appears, set copy of shared.txt (02-01) is newer than the P5 one
      assert.deepEqual(await ls(null, "Data"), { folders: ["a", "c", "p"], files: ["shared.txt:3:set"] });
      assert.deepEqual((await ls(null, "Data/p")).files, ["report.txt:100:p5"]);
      assert.deepEqual((await ls(null, "Data/c")).files, ["new.txt:5:set"]);

    };
    await asOfChecks(); // no dir_presence yet: the subtree scan
    const sets = await query("SELECT COUNT(*) c FROM dir_presence");
    assert.equal(sets[0].c, "0");
    const run = async (stmt) => { const r = await query(stmt); return r.map((o) => Object.values(o)); };
    await rp.rebuildP5Presence(run, "client1");
    await rp.rebuildSetPresence(run, sid);
    assert.ok(Number((await query("SELECT COUNT(*) c FROM dir_presence"))[0].c) > 0);
    await asOfChecks(); // the same answers from dir_presence
    // roll-up: the ancestors of late/deep carry its interval
    const pr = await query("SELECT first_at, last_at FROM dir_presence WHERE src='p5:client1' AND dir_id=?", [dirs.get("/Volumes/Data/late")]);
    assert.equal(pr.length, 1);
    assert.equal(Number(pr[0].last_at) - Number(pr[0].first_at), 3 * 86400);

    // listing carries the source needed for the location marker and the link
    const l = await ex.listDir(query, view, null, "Data/a");
    const x = l.files.find((f) => f.name === "x.txt");
    assert.equal(x.source.tarName, "base/Data/Data-base-20260201.tar.zst");
    assert.equal(x.source.path, "Data/a/x.txt");
    const rep = (await ex.listDir(query, view, null, "Data/p")).files[0];
    assert.equal(rep.source.path, "/Volumes/Data/p/report.txt");

    // backup points: newest first, distinct, both sources
    const pts = (await ex.backupPoints(query, view)).map((t) => new Date(t * 1000).toISOString().slice(0, 16));
    assert.deepEqual(pts, ["2026-02-01T03:00", "2026-01-08T03:00", "2026-01-05T03:00", "2026-01-02T03:00", "2026-01-01T03:00"]);

    // search with the as-of rule, newest wins per view path, deleted hidden
    const s = async (at, pat) => (await ex.searchView(query, view, at === null ? null : U(at), pat)).files.map((f) => `${f.path}:${f.size}`);
    assert.deepEqual(await s("2026-01-03T00:00:00", "x.txt"), ["Data/a/x.txt:10"]);
    assert.deepEqual(await s("2026-01-06T00:00:00", "x.txt"), ["Data/a/x.txt:11"]);
    assert.deepEqual(await s(null, "x.txt"), ["Data/a/x.txt:12"]);
    assert.deepEqual(await s("2026-01-03T00:00:00", "z.txt"), ["Data/b/z.txt:30"]);
    assert.deepEqual(await s("2026-01-06T00:00:00", "z.txt"), []);
    assert.deepEqual(await s(null, "z.txt"), []);
    assert.deepEqual(await s("2026-01-03T00:00:00", "deadfile.txt"), ["Data/gone/deadfile.txt:7"]);
    assert.deepEqual(await s("2026-01-06T00:00:00", "deadfile.txt"), []);
    assert.deepEqual(await s(null, "*.txt"), ["Data/a/x.txt:12", "Data/a/y.txt:20", "Data/c/new.txt:5", "Data/p/report.txt:100", "Data/shared.txt:3"]);
  } finally {
    await srv.stop();
    rmSync(out, { recursive: true, force: true });
  }
});
