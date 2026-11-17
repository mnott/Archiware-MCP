// Timing of the /explore folder query on generated entries (default 5M). Usage: PATH=<mysql bin>:$PATH node scripts/bench-folder.mjs [rows]
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const have = spawnSync("mysqld", ["--version"]).status === 0 && spawnSync("mysql", ["--version"]).status === 0;

async function startMysqld(db) {
  // short path: unix socket paths are limited to ~100 characters
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "awx-"));
  const data = join(dir, "data");
  const socket = join(dir, "s.sock");
  const init = spawnSync("mysqld", ["--no-defaults", "--initialize-insecure", `--datadir=${data}`, `--log-error=${join(dir, "init.log")}`]);
  if (init.status !== 0) throw new Error(`mysqld init failed: ${init.stderr}`);
  const proc = spawn("mysqld", ["--no-defaults", `--datadir=${data}`, `--socket=${socket}`, "--skip-networking", `--pid-file=${join(dir, "p.pid")}`, `--log-error=${join(dir, "err.log")}`, "--innodb-buffer-pool-size=128M", "--innodb-flush-log-at-trx-commit=0", "--skip-log-bin"], { stdio: "ignore" });
  const cli = (args, input) => spawnSync("mysql", ["--no-defaults", "-S", socket, "-uroot", "--default-character-set=utf8mb4", ...args], { input, encoding: "utf8", maxBuffer: 1 << 28 });
  for (let i = 0; i < 120; i++) {
    if (cli(["-e", "select 1"]).status === 0) break;
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) throw new Error("mysqld did not start");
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


const N = Number(process.argv[2] ?? 5_000_000);
const out = mkdtempSync(join(tmpdir(), "awx-js-"));
const tsc = spawnSync("npx", ["tsc", join(root, "web/src/explore.ts"), "--outDir", out, "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--strict", "--skipLibCheck"], { encoding: "utf8", cwd: root });
if (tsc.status !== 0) throw new Error(tsc.stdout + tsc.stderr);
const ex = await import(pathToFileURL(join(out, "explore.js")).href);
const { SCHEMA } = await import(pathToFileURL(join(root, "dist/catalog.js")).href);
const srv = await startMysqld("archive_catalog");
const { query } = srv;
try {
  for (const s of SCHEMA) await query(s);
  await query("INSERT INTO sets(name, source_root, pack_root, status) VALUES ('big','macpack:big','/srv/out','packed')");
  const sid = (await query("SELECT id FROM sets"))[0].id;
  await query("INSERT INTO tars(set_id,name,path,bytes,files,kind,unit,packed_at) VALUES (?, 'base/Data/Data-base-20260101.tar.zst','/srv/out/x',1,1,'base','Data','2026-01-01 03:00:00')", [Number(sid)]);
  const tid = (await query("SELECT id FROM tars"))[0].id;
  // 2001 directories under Data/: d0 = the listed folder (N/2 files), the rest share the other half
  await query("INSERT INTO dirs(path,h) VALUES ('Data', UNHEX(LEFT(SHA2('Data',256),32)))");
  await query("INSERT INTO dirs(path,h,parent_id) SELECT CONCAT('Data/d',n), UNHEX(LEFT(SHA2(CONCAT('Data/d',n),256),32)), (SELECT id FROM dirs WHERE path='Data') FROM (SELECT a.n+10*b.n+100*c.n+1000*d.n AS n FROM (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a, (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b, (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) c, (SELECT 0 n UNION SELECT 1 UNION SELECT 2) d) t WHERE n<=2000");
  const t0 = Date.now();
  const half = Math.floor(N / 2);
  await query(`INSERT /*+ SET_VAR(cte_max_recursion_depth=10000000) */ INTO entries(set_id,tar_id,path,basename,size,mtime,dir_id,deleted) WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<${half}) SELECT ${sid},${tid},CONCAT('Data/d0/f',i),CONCAT('f',i),i,FROM_UNIXTIME(1767225600),(SELECT id FROM dirs WHERE path='Data/d0'),0 FROM s`);
  await query(`INSERT /*+ SET_VAR(cte_max_recursion_depth=10000000) */ INTO entries(set_id,tar_id,path,basename,size,mtime,dir_id,deleted) WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<${N - half}) SELECT ${sid},${tid},CONCAT('Data/d',1+MOD(i,2000),'/g',i),CONCAT('g',i),i,FROM_UNIXTIME(1767225600),(SELECT id FROM dirs WHERE path=CONCAT('Data/d',1+MOD(i,2000))),0 FROM s`);
  // one folder of exactly 100k entries (the restore browser must show its first page in under 1 s)
  await query("INSERT INTO dirs(path,h,parent_id) VALUES ('Data/big', UNHEX(LEFT(SHA2('Data/big',256),32)), (SELECT id FROM (SELECT id FROM dirs WHERE path='Data') x))");
  await query(`INSERT /*+ SET_VAR(cte_max_recursion_depth=10000000) */ INTO entries(set_id,tar_id,path,basename,size,mtime,dir_id,deleted) WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<100000) SELECT ${sid},${tid},CONCAT('Data/big/h',i),CONCAT('h',i),i,FROM_UNIXTIME(1767225600),(SELECT id FROM dirs WHERE path='Data/big'),0 FROM s`);
  await query("ANALYZE TABLE entries, dirs"); // fresh bulk-loaded tables have no statistics: the planner would guess wrong
  console.log(`generated ${N} entries in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const total = (await query("SELECT COUNT(*) c FROM entries"))[0].c;
  const view = { name: "big", members: [{ source: "set", set: "big", prefix: "" }] };
  for (const d of ["Data/d1", "Data", "Data/d0"]) {
    const t = Date.now();
    const l = await ex.listDir(query, view, null, d);
    console.log(`listDir ${d}: ${l.folders.length} folders ${l.files.length} files truncated=${l.truncated} in ${Date.now() - t} ms (entries=${total}; includes mysql client spawn)`);
  }
  for (const [d, sort, desc, offset] of [["Data/big", "name", false, 0], ["Data/big", "size", true, 0], ["Data/big", "name", false, 100000 - 200], ["Data", "name", false, 0], ["Data/d1", "mtime", true, 0]]) {
    const t = Date.now();
    const p = await ex.pageDir(query, view, null, d, { sort, desc, offset, limit: 200 });
    console.log(`pageDir ${d} sort=${sort}${desc ? " desc" : ""} offset=${offset}: ${p.folders.length} folders ${p.files.length} files hasNext=${p.hasNext} in ${Date.now() - t} ms (includes mysql client spawn)`);
  }
  // ---- P5 client: N rows over 100 directories below a view-root folder "Daten" (>= 1M files below it), ~50 distinct btimes;
  // all files of s0..s98 are ended (dtime), only s99 is alive: the old subtree check must walk dead rows to find the one visible folder
  const rp = await import(pathToFileURL(join(root, "dist/presence.js")).href);
  await query("INSERT INTO dirs(path,h) VALUES ('/', UNHEX(LEFT(SHA2('/',256),32)))");
  await query("INSERT INTO dirs(path,h,parent_id) VALUES ('/Daten', UNHEX(LEFT(SHA2('/Daten',256),32)), (SELECT id FROM (SELECT id FROM dirs WHERE path='/') x))");
  await query("INSERT INTO dirs(path,h,parent_id) SELECT CONCAT('/Daten/s',n), UNHEX(LEFT(SHA2(CONCAT('/Daten/s',n),256),32)), (SELECT id FROM (SELECT id FROM dirs WHERE path='/Daten') x) FROM (SELECT a.n+10*b.n AS n FROM (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a, (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b) t");
  await query("INSERT INTO names(name,h) VALUES ('f', UNHEX(LEFT(SHA2('f',256),32)))");
  const t1 = Date.now();
  await query(`INSERT /*+ SET_VAR(cte_max_recursion_depth=10000000) */ INTO p5_files(client,eid,btime,pid,name_id,dir_id,dtime,mtime,size,type) WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<${N}) SELECT 'Laptop', i, 1767225600+86400*MOD(i,50), 1, (SELECT id FROM names LIMIT 1), (SELECT id FROM dirs WHERE path=CONCAT('/Daten/s',MOD(i,100))), IF(MOD(i,100)=99, 0, 1767225600+86400*MOD(i,50)+1000), 1767225600, i, 2 FROM s`);
  await query("ANALYZE TABLE p5_files, dirs");
  console.log(`generated ${N} p5 rows in ${((Date.now() - t1) / 1000).toFixed(0)} s`);
  const pview = { name: "Laptop", members: [{ source: "p5", client: "Laptop", prefix: "/" }] };
  const oldPoints = async () => query("SELECT DISTINCT btime FROM p5_files WHERE client=? ORDER BY btime DESC LIMIT 300", ["Laptop"]);
  const timed = async (label, fn) => {
    const t = Date.now();
    const r = await fn();
    console.log(`${label}: ${Date.now() - t} ms (includes mysql client spawn)`);
    return r;
  };
  const run = async (stmt) => (await query(stmt)).map((o) => Object.values(o));
  const phase = async (name) => {
    const pts = await timed(`[${name}] backupPoints (skip scan, one query per step, each step includes a mysql client spawn here)`, () => ex.backupPoints(query, pview));
    // the same 50 seeks in ONE client call: the server-side cost without a mysql client spawn per step
    await timed(`[${name}] backupPoints seeks only (${pts.length} MAX seeks, one client call)`, () => query(pts.map((p) => `SELECT MAX(btime) FROM p5_files WHERE client='Laptop' AND btime<${p};`).join("\n")));
    if (name === "before") { const o = await timed("[before] old SELECT DISTINCT btime ...", oldPoints); assert.equal(o.length, pts.length); }
    console.log(`  ${pts.length} distinct btimes`);
    for (const d of ["", "Daten"]) {
      const l = await timed(`[${name}] listDir Laptop root=${JSON.stringify(d)}`, () => ex.listDir(query, pview, null, d));
      console.log(`  ${l.folders.length} folders ${l.files.length} files`);
    }
    const l2 = await timed(`[${name}] set big listDir "Data" (folders below 100k/5M entries)`, () => ex.listDir(query, view, null, "Data"));
    console.log(`  ${l2.folders.length} folders`);
  };
  await phase("before"); // no dir_presence rows: the old subtree EXISTS path
  const r0 = Date.now();
  await rp.rebuildP5Presence(run, "Laptop");
  const r1 = Date.now();
  await rp.rebuildSetPresence(run, Number(sid));
  console.log(`rebuild dir_presence: p5 ${N} rows ${r1 - r0} ms, set ${N + 100000} entries ${Date.now() - r1} ms`);
  await phase("after");
} finally {
  await srv.stop();
}
