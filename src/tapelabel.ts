/**
 * tape_label: a printable "tape box label" for one volume — everything P5
 * recorded as written onto it, so the operator can stick it in the transport
 * box before the tape goes offsite.
 *
 * Read-only over nsdchat only (never opens any P5 SQLite database):
 * - the volume itself (label, barcode, pool, mediatype, used size, expiry)
 * - completed jobs of the volume's pool, enumerated by walking job ids downward
 *   exactly like job_history does; a job belongs to the volume when its
 *   protocol's "Volumes" table lists the volume's label or barcode.
 * Per job: source path (leading /mnt stripped), Full/Incremental save, start
 * time, totalkbytes and totalfiles, completion.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArchiwareConfig } from "./config.js";
import { nsdchatCalls, parseTclList, P5Error, type CallResult } from "./transport.js";
import { pools, volumesByIds, type VolumeInfo } from "./operations.js";

const out = (r: CallResult | undefined): string | null => {
  if (!r || r.rc !== 0) return null;
  const t = r.out.trim();
  return t === "" || t === "<empty>" ? null : t;
};

// ---------------------------------------------------------------------------
// Protocol parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

export interface ProtocolJob {
  /** Source path as printed ("Full save of: /mnt/data-grave/D2D2T/seafile" -> "/data-grave/D2D2T/seafile"). */
  source: string | null;
  /** "full" | "incremental" | null. */
  saveType: "full" | "incremental" | null;
  start: string | null;
  completion: string | null;
  /** P5 return code of the job (0 ok, 3/42 warning); null when the protocol gives none. */
  returnCode: number | null;
  /** Labels of ALL pool volumes this job wrote to (from the protocol's Volumes table). */
  volumes: string[];
}

/** Raw protocol text of one job -> what the label needs (sizes come from Job <id> attrs, not the text). */
export function parseProtocol(protocol: string | null): ProtocolJob {
  return {
    source: protocolSource(protocol),
    saveType: protocolSaveType(protocol),
    start: protocolStart(protocol),
    completion: protocol?.match(/Completion:\s*(\w+)/)?.[1]?.toLowerCase() ?? null,
    returnCode: protocolReturnCode(protocol),
    volumes: protocolVolumes(protocol),
  };
}

/** P5 return code of a job from its protocol ("return code: 42" / "Return code 3"); null when absent. */
export function protocolReturnCode(protocol: string | null): number | null {
  const m = protocol?.match(/return\s*code[:\s]+(\d+)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** True when a job completed with a warning: completion "warning" or P5 return codes 3/42. */
export function isWarningJob(completion: string | null, returnCode: number | null): boolean {
  if ((completion ?? "") === "warning") return true;
  return returnCode === 3 || returnCode === 42;
}

/** True when a job was cancelled (P5 status "cancelled" or completion "cancelled"/"exception"). */
export function isCancelledJob(j: { status?: string | null; completion: string | null }): boolean {
  const s = (j.status ?? "").toLowerCase();
  const c = (j.completion ?? "").toLowerCase();
  return s === "cancelled" || c === "cancelled" || c === "exception";
}

/** Strip Tcl braces from a braced token: "{/mnt/data-grave/Clients/Backup ..." -> "/mnt/data-grave/Clients/Backup ...". */
export function stripTclBraces(s: string): string {
  let t = s.trim();
  while (t.startsWith("{") && t.endsWith("}") && t.length >= 2) {
    t = t.slice(1, -1);
  }
  return t;
}

const MONTHS: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

/** "Client time: 16-Nov-2026 10:38:32." -> "2026-11-16 10:38". */
export function protocolStart(protocol: string | null): string | null {
  const m = protocol?.match(/Client time:\s*(\d{1,2})-(\w{3})-(\d{4}) (\d{2}):(\d{2})/);
  if (!m || !MONTHS[m[2]]) return null;
  return `${m[3]}-${MONTHS[m[2]]}-${m[1].padStart(2, "0")} ${m[4]}:${m[5]}`;
}

/** "Full save of: /mnt/..." -> "/..."; braced Tcl paths with spaces keep the whole path; else null. */
export function protocolSource(protocol: string | null): string | null {
  if (!protocol) return null;
  const m = protocol.match(/^\s*(Full|Incremental)\s+save\s+of:\s*([^\n]*)/i);
  if (!m) return null;
  let rest = m[2].trim();
  // P5 appends " to pool <pool>." after the source path — strip it before
  // dealing with braces, so a braced path with spaces survives intact.
  rest = rest.replace(/\s+to\s+pool\s+[^\s]+\.?\s*$/i, "").trim();
  rest = rest.replace(/\.$/, "");
  rest = stripTclBraces(rest);
  if (rest.startsWith("/mnt/")) rest = rest.slice(4);
  return rest;
}

export function protocolSaveType(protocol: string | null): "full" | "incremental" | null {
  const m = protocol?.match(/^\s*(Full|Incremental)\s+save\s+of:/i);
  if (!m) return null;
  return m[1].toLowerCase() === "full" ? "full" : "incremental";
}

/** Characters that glue a label/barcode to neighbouring text (a whole token must not be adjacent to them). */
const LABEL_CHAR = /[A-Za-z0-9._-]/;

/** True when `token` appears in `line` as a whole token, case-insensitive. */
export function hasWholeToken(line: string, token: string): boolean {
  const t = token.toUpperCase();
  const s = line.toUpperCase();
  let from = 0;
  for (;;) {
    const at = s.indexOf(t, from);
    if (at < 0) return false;
    const beforeOk = at === 0 || !LABEL_CHAR.test(s[at - 1]);
    const afterOk = at + t.length >= s.length || !LABEL_CHAR.test(s[at + t.length]);
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
}

/** Index of the "Volumes" header line — a line whose trimmed text is exactly "Volumes" (P5 indents it). */
function volumesHeaderIndex(protocol: string): number {
  const lines = protocol.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "Volumes") return i;
  }
  return -1;
}

/**
 * Rows of the protocol's "Volumes" table: the rows after the header line,
 * skipping the column-header row (first word "Label") and stopping at the first
 * empty line — so text below the table ("File lookup summary", WARNING notices)
 * can never be read as volume rows. Returns null when no "Volumes" line exists.
 */
function volumesTableRows(protocol: string): string[] | null {
  const lines = protocol.split("\n");
  const headerIdx = volumesHeaderIndex(protocol);
  if (headerIdx < 0) return null;
  const rows: string[] = [];
  for (const line of lines.slice(headerIdx + 1)) {
    const t = line.trim();
    if (t === "") break; // table ends at the first empty line
    if (t.split(/\s+/)[0] === "Label") continue; // column header row
    rows.push(t);
  }
  return rows;
}

/**
 * Labels of the pool volumes this job wrote to, read from the protocol's
 * "Volumes" table (first column of each row). Restricted to the table region so
 * that a tape name mentioned elsewhere does not qualify a job. Matching is by
 * whole token: "Yearly.0001" must NOT match inside "Multimedia-Yearly.0001".
 */
export function protocolVolumes(protocol: string | null): string[] {
  if (!protocol) return [];
  const rows = volumesTableRows(protocol);
  if (!rows) return [];
  const vols: string[] = [];
  for (const row of rows) {
    const first = row.split(/\s+/)[0];
    if (first && first !== "Volumes") vols.push(first);
  }
  return vols;
}

/**
 * True when the protocol's "Volumes" table lists a row carrying this volume's
 * label or barcode as a whole token. Matching is restricted to the table region
 * so that a tape name mentioned elsewhere (inventory listings, notices) does not
 * qualify a job. Whole-token matching prevents "Yearly.0001" from matching the
 * substring inside "Multimedia-Yearly.0001".
 */
export function protocolHasVolume(protocol: string | null, label: string | null, barcode: string | null): boolean {
  if (!protocol) return false;
  const rows = volumesTableRows(protocol);
  // No "Volumes" header at all (older protocols print the bare column header):
  // fall back to scanning the whole text. With a header present, only the table
  // region counts — text below it can never qualify a job.
  const lines = rows ?? protocol.split("\n").slice(1);
  for (const line of lines) {
    if (label && hasWholeToken(line, label)) return true;
    if (barcode && hasWholeToken(line, barcode)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Job walk (same downward id walk as job_history, filtered by pool)
// ---------------------------------------------------------------------------

const ID_BATCH = 100;

/** One nsdchat round trip reads status/describe/protocol of a block of ids. */
export function labelScanScript(ids: number[], pool: string): string {
  return [
    `set pool {${pool}}`,
    `set r {}`,
    `foreach i {${ids.join(" ")}} {`,
    `if {[catch {Job $i status} s] || $s eq ""} {lappend r [list $i MISS]; continue}`,
    // Cancelled jobs are kept: their data IS on the tapes (the save ran before
    // the cancel), so they must be listed on the label.
    `if {$s ne "completed" && $s ne "warning" && $s ne "failure" && $s ne "cancelled"} {lappend r [list $i SKIP]; continue}`,
    `set rec [list]`,
    `foreach m {completion totalkbytes totalfiles runat} {if {[catch {Job $i $m} v]} {set v ""}; lappend rec $v}`,
    `if {[catch {Job $i describe} d]} {set d ""}`,
    // P5's own index-save jobs describe themselves as "Save backup index for ..." —
    // they list the pool volumes too but wrote no client data.
    `if {[string first "Save backup index" $d] >= 0} {lappend r [list $i SKIP]; continue}`,
    `if {[catch {Job $i protocol} p]} {set p ""}`,
    // Only data-save jobs count: P5's own index-save jobs and barcode inventories
    // also list pool volumes, but they are not backups of client data.
    `if {[string first "Save backup index" $p] >= 0 || [string first "/usr/local/aw/config/index/" $p] >= 0} {lappend r [list $i SKIP]; continue}`,
    // The volume table sits after the header; the tail holds config-db notices.
    // Keep the head (source, client time) and the whole region around "Volumes".
    // P5 indents the header, so "\\nVolumes\\n" never matches: find the first
    // occurrence of "Volumes\\n", then step back to the preceding newline so the
    // tail starts at the beginning of the header line. Join head and tail with a
    // newline — cutting head mid-line would glue the header onto head text.
    `set volidx [string first "Volumes\\n" $p]`,
    `if {$volidx >= 0} {set nl [string last "\\n" [string range $p 0 $volidx]]; if {$nl >= 0} {set volidx [expr {$nl + 1}]}}`,
    `if {$volidx < 0 || [string length $p] <= 1900} {set head [string range $p 0 2000]; set tail ""} elseif {$volidx <= 400} {set head [string range $p 0 [expr {$volidx - 1}]]; set tail [string range $p $volidx [expr {$volidx + 1500}]]} else {set head [string range $p 0 400]; set tail [string range $p $volidx [expr {$volidx + 1500}]]}`,
    `if {$tail eq ""} {lappend r [list $i $s $d $rec $head]} else {lappend r [list $i $s $d $rec "$head\\n$tail"]}`,
    `}`,
    `set r`,
  ].join("\n");
}

interface WalkRow {
  id: string;
  status: string;
  describe: string | null;
  completion: string;
  kbytes: number;
  files: number;
  runat: number;
  protocol: string;
}

/**
 * Downward id walk like job_history, but P5's job database holds a gap of
 * ~500 recycled ids (old jobs are purged in blocks), so the miss run must be
 * long enough to cross it — otherwise the walk stops above the tape's jobs.
 */
async function walkJobIds(cfg: ArchiwareConfig, pool: string, maxScan = 6000): Promise<WalkRow[]> {
  const head = await nsdchatCalls(cfg, [["Job", "names"], ["Job", "running"], ["Job", "pending"]]);
  const known = [0, 1, 2].flatMap((i) => parseTclList(out(head[i]))).map(Number).filter(Number.isFinite);
  // Scheduled jobs sit above the executed ones; scanning them only wastes time.
  let id = (known.length ? Math.max(...known) : 0) - 5;
  const rows: WalkRow[] = [];
  let scanned = 0;
  let misses = 0;

  while (id > 0 && scanned < maxScan) {
    const ids: number[] = [];
    for (let i = 0; i < ID_BATCH && id - i > 0; i++) ids.push(id - i);
    id -= ids.length;
    scanned += ids.length;
    const raw = out((await nsdchatCalls(cfg, [[labelScanScript(ids, pool)], [pool]], Math.max(cfg.timeoutMs, 120_000)))[0]);
    for (const rec of parseTclList(raw).map((e) => parseTclList(e))) {
      const [jid, status, describe, attrs, protocol] = rec.map((v) => (v === "<empty>" ? "" : v));
      if (status === "MISS") {
        // P5 purges old jobs in blocks, so a long run of missing ids is normal.
        // Stop only after crossing the purge gap: 2000 consecutive misses.
        if (++misses >= 2000) return rows;
        continue;
      }
      misses = 0;
      if (status === "SKIP") continue;
      const [completion, kbs, filesS, runatS] = parseTclList(attrs || "").map((v) => (v === "<empty>" ? "" : v));
      rows.push({
        id: jid,
        status,
        describe: describe || null,
        completion: completion || "",
        kbytes: Number(kbs ?? 0) || 0,
        files: Number(filesS ?? 0) || 0,
        runat: Number(runatS ?? 0) || 0,
        protocol,
      });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** KiB -> human units with binary suffixes (TiB/GiB/...), matching the reference label. */
export function kbToHumanBinary(kib: number): string {
  if (!Number.isFinite(kib) || kib <= 0) return "0 B";
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let v = kib;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

const thousands = (n: number) => n.toLocaleString("de-DE").replace(/,/g, " ");

/** P5 plan describes read "... - 'localhost'"; the label only wants the plan name. */
export function shortPlanName(describe: string): string {
  return describe.split(" - ")[0].trim();
}

/** Unix epoch seconds -> "YYYY-MM-DD HH:MM" (local time). */
export function formatEpoch(sec: number): string | null {
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const d = new Date(sec * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export interface LabelVolume {
  id: string;
  label: string | null;
  barcode: string | null;
  pool: string | null;
  mediatype: string | null;
  usedsize_kb: number;
  dateexpires: string | null;
}

export interface LabelJob {
  id: string;
  source: string | null;
  saveType: "full" | "incremental" | null;
  start: string | null;
  completion: string | null;
  /** P5 status of the job ("completed" | "warning" | "failure" | "cancelled"); null when unknown. */
  status?: string | null;
  /** P5 return code of the job (0 ok, 3/42 warning); null when the protocol gives none. */
  returnCode?: number | null;
  /**
   * End of the job, "YYYY-MM-DD HH:MM". P5 exposes no per-job end time over
   * nsdchat (runat/endtime/... are all empty for completed jobs), so this is
   * null unless a caller supplies it.
   */
  end: string | null;
  /** Plan describe text as P5 prints it. */
  plan: string | null;
  kbytes: number;
  files: number;
  /** Labels of all pool volumes this job wrote to (from its protocol's Volumes table). */
  volumes?: string[];
}

export interface LabelData {
  volume: LabelVolume;
  jobs: LabelJob[];
  /** Plan names of the data-save jobs (inventory/index jobs excluded), comma-separated. */
  plan: string | null;
}

export function renderLabel(data: LabelData): string {
  const v = data.volume;
  const title = `${v.label ?? v.id}${v.barcode ? ` · ${v.barcode}` : ""}${v.mediatype ? ` · ${v.mediatype}` : ""}`;
  const lines: string[] = [`# ${title}`, ""];

  // Header table. Only real data saves (Full/Incremental save of:) define the
  // plan, the written window and the job range — inventory jobs and P5's own
  // index saves list the tape too but wrote no client data.
  // Cancelled jobs with no bytes written are noise — they stay out of the
  // header counts and the table (their data never reached the tape).
  const saves = data.jobs.filter((j) => j.saveType !== null && !(isCancelledJob(j) && j.kbytes === 0 && j.files === 0));
  // Plan names come from the saves (cut at the first " - "), unless precomputed.
  // Alphabetical so the order is stable across runs.
  const planNames = data.plan ? [data.plan] : [...new Set(saves.map((j) => j.plan).filter((p): p is string => !!p).map(shortPlanName))].sort();
  const fmtDay = (s: string) => s.slice(0, 10);
  const fmtTime = (s: string) => s.slice(11, 16);
  // "2026-11-16 10:37" is not a number — compare the strings directly.
  const starts = saves.map((j) => j.start).filter((s): s is string => s !== null).sort();
  const ends = saves.map((j) => j.end).filter((s): s is string => s !== null).sort();
  // P5 exposes no per-job end time over nsdchat (runat/endtime are empty for
  // completed jobs), so when nothing supplies an end we show the latest start.
  const lastEnd = ends.length ? ends[ends.length - 1] : starts.length ? starts[starts.length - 1] : null;
  const written = starts.length && lastEnd
    ? `${fmtDay(starts[0])} ${fmtTime(starts[0])} – ${fmtDay(lastEnd)} ${fmtTime(lastEnd)}`
    : "unknown";

  const ids = saves.map((j) => Number(j.id)).filter(Number.isFinite).sort((a, b) => a - b);
  // Counts and totals cover only the data saves — inventory/index jobs are noise.
  // A cancelled job whose save was interrupted is not a failure: its data IS on
  // the tape, so it is counted as "N cancelled" and marked in the table.
  const ok = saves.filter((j) => (j.completion ?? "") === "success" || (j.completion ?? "") === "completed").length;
  const warn = saves.filter((j) => isWarningJob(j.completion, j.returnCode ?? null)).length;
  const cancelled = saves.filter((j) => isCancelledJob(j)).length;
  const fail = saves.filter((j) => (j.completion ?? "") === "failure" && !isCancelledJob(j)).length;

  const totalKib = saves.reduce((s, j) => s + j.kbytes, 0);
  const totalFiles = saves.reduce((s, j) => s + j.files, 0);
  const anySpanning = saves.some((j) => (j.volumes ?? []).some((x) => x !== v.label));
  const spanningNote = anySpanning ? "; spanning jobs counted in full" : "";

  lines.push("| | |");
  lines.push("|---|---|");
  lines.push(`| Pool | ${v.pool ?? "?"}${planNames.length ? ` (plan ${planNames.join(", ")})` : ""} |`);
  lines.push(
    `| Written | ${written}, jobs ${ids.length ? `${ids[0]}–${ids[ids.length - 1]}` : "none"}, ${ok} ok / ${warn} warning / ${cancelled} cancelled / ${fail} failed |`,
  );
  lines.push(`| Size | ${kbToHumanBinary(totalKib)} in ${thousands(totalFiles)} files (tape shows ${v.usedsize_kb ? kbToHumanBinary(v.usedsize_kb) : "?"} used incl. P5 config/index copies)${spanningNote} |`);
  const exp = v.dateexpires ? v.dateexpires.slice(0, 10) : "not set";
  lines.push(`| Recycle | ${exp} |`);
  lines.push("| Out | ____-__-__ |");
  lines.push("| Back | ____-__-__ |");
  lines.push("");

  // Sources with data, sorted by size. Warning saves are listed and marked.
  // A job that wrote to more than one volume is spanning: mark it "continues on
  // <other>" when this tape is the first in the protocol's volume list,
  // "continued from <other>" when this tape is a later one. A job writes to one
  // pool only, so every volume in its protocol table is a pool volume. The word
  // "spans" is added so the reader knows the full size is counted on every tape.
  const spanningMark = (j: LabelJob): string | null => {
    const jvols = j.volumes ?? [];
    const others = jvols.filter((x) => x !== v.label);
    if (!others.length) return null;
    const curIdx = jvols.indexOf(v.label ?? "");
    const parts = others.map((o) => {
      const otherIdx = jvols.indexOf(o);
      return curIdx >= 0 && otherIdx > curIdx ? `continues on ${o}` : `continued from ${o}`;
    });
    return `spans ${parts.join(", ")}`;
  };
  const bySource = new Map<string, { kbytes: number; files: number; warnings: number; cancelled: number; span: string | null }>();
  const zeroSources: string[] = [];
  for (const j of data.jobs) {
    if (!j.source) continue;
    // Cancelled jobs with no bytes written are noise — never listed.
    if (isCancelledJob(j) && j.kbytes === 0 && j.files === 0) continue;
    if (j.files === 0 && j.kbytes === 0) {
      if (!zeroSources.includes(j.source)) zeroSources.push(j.source);
      continue;
    }
    const e = bySource.get(j.source) ?? { kbytes: 0, files: 0, warnings: 0, cancelled: 0, span: null };
    e.kbytes += j.kbytes;
    e.files += j.files;
    if (isWarningJob(j.completion, j.returnCode ?? null)) e.warnings += 1;
    if (isCancelledJob(j)) e.cancelled += 1;
    const mark = spanningMark(j);
    if (mark && !e.span) e.span = mark;
    bySource.set(j.source, e);
  }
  const rows = [...bySource.entries()].sort((a, b) => b[1].kbytes - a[1].kbytes);

  lines.push("## Sources with data");
  lines.push("");
  lines.push("| Source | Size | Files |");
  lines.push("|---|---:|---:|");
  for (const [src, e] of rows) {
    const marks: string[] = [];
    if (e.warnings > 0) marks.push("warning");
    if (e.cancelled > 0) marks.push("cancelled, incomplete");
    if (e.span) marks.push(e.span);
    lines.push(`| ${src} | ${kbToHumanBinary(e.kbytes)} | ${thousands(e.files)}${marks.length ? ` (${marks.join(", ")})` : ""} |`);
  }
  if (rows.length === 0) lines.push("| (nothing recorded on this tape) | – | – |");
  lines.push("");

  if (zeroSources.length) {
    lines.push(`Saved as empty (0 files): ${zeroSources.join(", ")}.`);
    lines.push("");
  }

  return lines.join("\n");
}

/** "<label> <barcode> - <YYYY-MM>.md", sanitized for the filesystem. */
export function labelFileName(label: string | null, barcode: string | null, now = new Date()): string {
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const base = [label ?? "", barcode ?? ""].filter(Boolean).join(" ");
  return `${base.replace(/[^\w.\- ]+/g, "_")} - ${stamp}.md`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function tapeLabel(cfg: ArchiwareConfig, ref: string, write = false): Promise<{ markdown: string; savedTo?: string }> {
  if (!ref) throw new P5Error("give a volume id, label or barcode");

  // Pool membership comes from the pool volume lists (cheap), not a full volumes() scan.
  const poolList = await pools(cfg);
  let vol: VolumeInfo | null = null;
  let pool: string | null = null;

  if (/^\d+$/.test(ref)) {
    const direct = await volumesByIds(cfg, [ref]);
    if (direct.length && direct[0].label) {
      vol = direct[0];
      pool = poolList.find((p) => p.volumes.includes(vol!.id))?.name ?? null;
    }
  } else {
    const needle = ref.toLowerCase();
    for (const p of poolList) {
      if (p.volumes.some((v) => v.toLowerCase() === needle)) {
        pool = p.name;
        break;
      }
    }
    if (!pool) {
      for (const p of poolList) {
        const vs = await volumesByIds(cfg, p.volumes);
        vol = vs.find((x) => x.label?.toLowerCase() === needle || x.barcode?.toUpperCase() === ref.toUpperCase()) ?? null;
        if (vol) {
          pool = p.name;
          break;
        }
      }
    }
  }

  if (!vol && pool) {
    const vs = await volumesByIds(cfg, [ref]);
    vol = vs.find((x) => x.label) ?? null;
  }
  if (!vol) throw new P5Error(`no volume with id, label or barcode "${ref}"`);
  if (!pool) throw new P5Error(`volume ${vol.id} (${vol.label ?? "?"}) is in no pool: cannot find the jobs that wrote to it`);

  const rows = await walkJobIds(cfg, pool);
  const jobs: LabelJob[] = [];
  for (const r of rows) {
    if (!protocolHasVolume(r.protocol, vol.label, vol.barcode)) continue;
    const p = parseProtocol(r.protocol || null);
    // P5's own `Job <id> completion` (read by the walk) is authoritative: the
    // protocol text often carries no "Completion:" line at all.
    const completion = r.completion || p.completion || (r.status === "failure" ? "failure" : r.status === "cancelled" ? "cancelled" : r.status === "warning" ? "warning" : "success");
    // A cancelled job with no bytes written is noise — it stays out of the table.
    if (r.status === "cancelled" && r.kbytes === 0 && r.files === 0) continue;
    jobs.push({
      id: r.id,
      ...p,
      status: r.status,
      completion,
      // P5 gives no per-job end time over nsdchat; the tape's own last-used
      // stamp (Volume <id> runat) is the only completion signal available.
      end: formatEpoch(r.runat),
      plan: r.describe,
      kbytes: r.kbytes,
      files: r.files,
      volumes: p.volumes,
    });
  }

  // Plan names: only the plans of real data saves, cut at the first " - ".
  const planNames = [...new Set(jobs.filter((j) => j.saveType !== null && j.plan).map((j) => shortPlanName(j.plan!)))];

  const data: LabelData = {
    volume: {
      id: vol.id,
      label: vol.label,
      barcode: vol.barcode,
      pool,
      mediatype: vol.mediatype,
      usedsize_kb: vol.usedsize_kb,
      dateexpires: vol.dateexpires,
    },
    jobs: jobs.sort((a, b) => Number(a.id) - Number(b.id)),
    plan: planNames.length ? planNames.join(", ") : null,
  };

  const markdown = renderLabel(data);

  if (write) {
    if (!cfg.labelDocsDir) throw new P5Error("config key labelDocsDir is not set: refusing to write; call without write:true or set it in the config");
    const dir = join(cfg.labelDocsDir, "Tape Labels");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, labelFileName(vol.label, vol.barcode));
    writeFileSync(file, markdown + "\n", "utf8");
    return { markdown, savedTo: file };
  }
  return { markdown };
}
