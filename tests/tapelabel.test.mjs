// Pure protocol parsing for tape_label: source, save type, volume membership,
// sizes/dates. Fixture is the real protocol of job 13688 (volume Monthly.0002 /
// P0007SL9). No P5, no network — dist/tapelabel.js is pure here.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCb);

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mod = await import(pathToFileURL(join(root, "dist/tapelabel.js")).href);

// Real protocol excerpt of job 13688 (Full save to pool Monthly).
const P13688 = [
  "Full save of: /mnt/data-grave/D2D2T/seafile to pool Monthly.",
  "Client time: 16-Nov-2026 10:38:32.",
  "Job 13688 totalkbytes: 3304395520",
  "Job 13688 totalfiles: 538",
  "Completion: success",
  "",
  "Label         Id     Location                               Barcode   Drive",
  "Monthly.0002  10171  Drive 2 (holding medium from Slot  8)  P0007SL9  sg6",
  "Monthly.0003  10172  Drive 3 (holding medium from Slot  9)  P0008SL9  sg7",
].join("\n");

test("protocolSource strips leading /mnt and keeps the path", () => {
  assert.equal(mod.protocolSource(P13688), "/data-grave/D2D2T/seafile");
  assert.equal(mod.protocolSource("Incremental save of: /mnt/data-backup/staging to pool Monthly."), "/data-backup/staging");
  assert.equal(mod.protocolSource(null), null);
  assert.equal(mod.protocolSource("Full restore of: /mnt/x"), null);
});

test("protocolSaveType distinguishes full from incremental", () => {
  assert.equal(mod.protocolSaveType(P13688), "full");
  assert.equal(mod.protocolSaveType("Incremental save of: /mnt/x to pool Monthly."), "incremental");
  assert.equal(mod.protocolSaveType(null), null);
});

test("protocolStart converts P5 client time", () => {
  assert.equal(mod.protocolStart(P13688), "2026-11-16 10:38");
  assert.equal(mod.protocolStart(null), null);
});

test("parseProtocol reads source, save type, start and completion", () => {
  const p = mod.parseProtocol(P13688);
  assert.equal(p.source, "/data-grave/D2D2T/seafile");
  assert.equal(p.saveType, "full");
  assert.equal(p.start, "2026-11-16 10:38");
  assert.equal(p.completion, "success");
});

test("protocolHasVolume matches label and barcode, rejects others", () => {
  assert.equal(mod.protocolHasVolume(P13688, "Monthly.0002", "P0007SL9"), true);
  assert.equal(mod.protocolHasVolume(P13688, "Monthly.0002", null), true);
  assert.equal(mod.protocolHasVolume(P13688, null, "P0007SL9"), true);
  assert.equal(mod.protocolHasVolume(P13688, "Monthly.0005", "P0005SL9"), false);
  assert.equal(mod.protocolHasVolume(null, "Monthly.0002", "P0007SL9"), false);
});

test("kbToHumanBinary renders reference units (3.15 TiB)", () => {
  assert.equal(mod.kbToHumanBinary(3304395520), "3.1 TiB");
  assert.equal(mod.kbToHumanBinary(0), "0 B");
});

test("header ignores inventory/index jobs for plan, window and job range", () => {
  // Inventory job (no save line) and P5 index-save job list the tape too;
  // only Full/Incremental saves define plan, written window and job ids.
  const INV = ["Barcode inventory for jukebox sg8:", "Slot  8 - not labeled - P0007SL9", "", "Volumes", "Monthly.0002  10171  Slot  8  P0007SL9  sg6"].join("\n");
  assert.equal(mod.protocolSaveType(INV), null);
  assert.equal(mod.protocolHasVolume(INV, "Monthly.0002", "P0007SL9"), true); // listed, but not a save

  const md = mod.renderLabel({
    volume: { id: "10171", label: "Monthly.0002", barcode: "P0007SL9", pool: "Monthly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [
      { id: "10039", source: null, saveType: null, start: null, completion: "success", end: null, plan: "Bar code Inventory for library sg8", kbytes: 0, files: 0 },
      { id: "13665", source: "/data-intern/vmware/docker", saveType: "full", start: "2026-11-16 10:37", completion: "success", end: null, plan: "Monthly - everything changed since the last Yearly (filter Since-Yearly) + late arrivals, 1st Sunday (LTO-9), 4 tapes rotating offsite, kept 100 days - 'localhost'", kbytes: 1979392, files: 796 },
      { id: "13725", source: null, saveType: null, start: null, completion: "success", end: null, plan: "Save backup index for 'localhost' to pool 'Monthly'", kbytes: 0, files: 1 },
      { id: "13858", source: "/data-grave/D2D2T/late-arrivals", saveType: "full", start: "2026-11-17 12:32", completion: "success", end: "2026-11-17 17:20", plan: "mcp-once-20261117-clients - 'localhost'", kbytes: 0, files: 0 },
    ],
    plan: null,
  });
  // Plan names come only from saves, cut at the first " - ".
  assert.match(md, /\| Pool \| Monthly \(plan Monthly, mcp-once-20261117-clients\) \|/);
  // Window: min start .. max end of saves (job 13665 has no end supplied, so it
  // falls back to its start); job range excludes inventory job 10039.
  assert.match(md, /\| Written \| 2026-11-16 10:37 – 2026-11-17 17:20, jobs 13665–13858, 2 ok \/ 0 warning \/ 0 cancelled \/ 0 failed \|/);
});

test("shortPlanName cuts at the first ' - '", () => {
  assert.equal(mod.shortPlanName("Monthly - everything changed since the last Yearly (filter Since-Yearly) + late arrivals, 1st Sunday (LTO-9), 4 tapes rotating offsite, kept 100 days - 'localhost'"), "Monthly");
  assert.equal(mod.shortPlanName("mcp-once-20261117-clients - 'localhost'"), "mcp-once-20261117-clients");
});

test("formatEpoch renders local 'YYYY-MM-DD HH:MM'", () => {
  assert.equal(mod.formatEpoch(0), null);
  const s = mod.formatEpoch(1765946400); // 2025-12-16T18:00:00Z
  assert.match(s, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

// --- Bug-fix fixtures (evidence from live tape_label 10160) -----------------

// Job 12710: Full save of: /mnt/data-grave/Filme to pool Multimedia-Yearly.
const P12710 = [
  "Full save of: /mnt/data-grave/Filme to pool Multimedia-Yearly.",
  "Client time: 16-Nov-2026 10:38:32.",
  "Job 12710 totalkbytes: 100",
  "Job 12710 totalfiles: 1",
  "Completion: success",
  "",
  "Volumes",
  "Multimedia-Yearly.0001  10157  Drive 2  P0009SL9  sg6",
].join("\n");

// Job 12746: warning + spanning (Yearly.0001 and Yearly.0002).
const P12746 = [
  "Full save of: /mnt/data-extern/Cloud/Seafile to pool Yearly.",
  "Client time: 16-Nov-2026 10:38:32.",
  "Job 12746 totalkbytes: 200",
  "Job 12746 totalfiles: 2",
  "Completion: warning",
  "return code: 42",
  "",
  "Volumes",
  "Yearly.0001  10160  Drive 2  P0010SL9  sg6",
  "Yearly.0002  10164  Drive 3  P0011SL9  sg7",
].join("\n");

// Job 12751/12752: Tcl braced path with spaces.
const P12751 = [
  "Full save of: {/mnt/data-grave/Clients/Backup 2026-11} to pool Yearly.",
  "Client time: 16-Nov-2026 10:38:32.",
  "Job 12751 totalkbytes: 300",
  "Job 12751 totalfiles: 3",
  "Completion: success",
  "",
  "Volumes",
  "Yearly.0001  10160  Drive 2  P0010SL9  sg6",
].join("\n");

test("whole-token volume match: Multimedia-Yearly.0001 must NOT qualify Yearly.0001", () => {
  assert.equal(mod.protocolHasVolume(P12710, "Yearly.0001", "P0010SL9"), false);
  assert.equal(mod.protocolHasVolume(P12710, "Multimedia-Yearly.0001", "P0009SL9"), true);
  assert.deepEqual(mod.protocolVolumes(P12710), ["Multimedia-Yearly.0001"]);
  // Barcode whole-token too: P0010SL9 must not match P0010SL90.
  const P_barcode = [
    "Full save of: /mnt/x to pool Yearly.",
    "Completion: success",
    "",
    "Volumes",
    "Yearly.0001  10160  Drive 2  P0010SL90  sg6",
  ].join("\n");
  assert.equal(mod.protocolHasVolume(P_barcode, null, "P0010SL9"), false);
});

test("warning jobs: isWarningJob and parseProtocol returnCode (P5 codes 3 and 42)", () => {
  assert.equal(mod.isWarningJob("warning", null), true);
  assert.equal(mod.isWarningJob(null, 3), true);
  assert.equal(mod.isWarningJob(null, 42), true);
  assert.equal(mod.isWarningJob("success", 0), false);
  assert.equal(mod.isWarningJob("success", null), false);
  assert.equal(mod.protocolReturnCode(P12746), 42);
  assert.equal(mod.protocolReturnCode(P13688), null);
  const p = mod.parseProtocol(P12746);
  assert.equal(p.completion, "warning");
  assert.equal(p.returnCode, 42);
  assert.equal(mod.isWarningJob(p.completion, p.returnCode), true);
});

test("warning jobs are listed and counted in the label header", () => {
  const md = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [
      { id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-16 10:38", completion: "warning", returnCode: 42, end: null, plan: "Yearly - everything - 'localhost'", kbytes: 200, files: 2, volumes: ["Yearly.0001", "Yearly.0002"] },
      { id: "12771", source: "/data-grave/vmware", saveType: "full", start: "2026-11-16 10:40", completion: "success", returnCode: 0, end: null, plan: "Yearly - everything - 'localhost'", kbytes: 100, files: 1, volumes: ["Yearly.0001"] },
    ],
    plan: null,
  });
  assert.match(md, /1 ok \/ 1 warning \/ 0 cancelled \/ 0 failed/);
  assert.match(md, /\| \/data-extern\/Cloud\/Seafile \| .* \(warning, spans continues on Yearly.0002\) \|/);
});

test("Tcl braced paths: strip braces and keep the full path", () => {
  assert.equal(mod.protocolSource(P12751), "/data-grave/Clients/Backup 2026-11");
  assert.equal(mod.stripTclBraces("{/mnt/data-grave/Clients/Backup 2026-11}"), "/mnt/data-grave/Clients/Backup 2026-11");
  // Two distinct braced paths are distinct rows, not merged.
  const md = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [
      { id: "12751", source: "/data-grave/Clients/Backup 2026-11", saveType: "full", start: "2026-11-16 10:38", completion: "success", end: null, plan: "Yearly - 'localhost'", kbytes: 300, files: 3, volumes: ["Yearly.0001"] },
      { id: "12752", source: "/data-grave/Clients/Backup 2026-12", saveType: "full", start: "2026-11-16 10:39", completion: "success", end: null, plan: "Yearly - 'localhost'", kbytes: 400, files: 4, volumes: ["Yearly.0001"] },
    ],
    plan: null,
  });
  assert.match(md, /\| \/data-grave\/Clients\/Backup 2026-11 \|/);
  assert.match(md, /\| \/data-grave\/Clients\/Backup 2026-12 \|/);
});

test("spanning jobs: continues on / continued from markers", () => {
  // This tape is the first in the volume list -> "continues on Yearly.0002".
  const md1 = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [{ id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-16 10:38", completion: "success", end: null, plan: "Yearly - 'localhost'", kbytes: 200, files: 2, volumes: ["Yearly.0001", "Yearly.0002"] }],
    plan: null,
  });
  assert.match(md1, /continues on Yearly\.0002/);
  // This tape is a later one -> "continued from Yearly.0001".
  const md2 = mod.renderLabel({
    volume: { id: "10164", label: "Yearly.0002", barcode: "P0011SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [{ id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-16 10:38", completion: "success", end: null, plan: "Yearly - 'localhost'", kbytes: 200, files: 2, volumes: ["Yearly.0001", "Yearly.0002"] }],
    plan: null,
  });
  assert.match(md2, /continued from Yearly\.0001/);
  assert.doesNotMatch(md2, /continues on/);
});

// --- Volume table region parsing (evidence: real protocol of job 12748) -----

// Verbatim tail of job 12748: indented "Volumes" header, column header row,
// one data row, then a blank line and free text ("File lookup summary", WARNING).
const P12748 = [
  "                                               Volumes",
  "Label        Id     Location          Barcode   Drive  ConfigBlkNo  Rewrites  WErrors    Recycle      ",
  "Yearly.0001  10160  Drive 2::Slot  9  P0010SL9  sg6    none         0         0          30-Oct-2036   ",
  "",
  "",
  "",
  "File lookup summary (approximative): 45659 directories with 336779 files inspected",
  "336784 forced, 27 missing, 26 marked deleted",
  "",
  "WARNING:",
  "check the file-access log!",
].join("\n");

test("protocolVolumes reads only the table: indented header, column row skipped, stops at blank line", () => {
  assert.deepEqual(mod.protocolVolumes(P12748), ["Yearly.0001"]);
  // Two-row table returns both labels in order.
  const two = [
    "                                               Volumes",
    "Label        Id     Location          Barcode   Drive",
    "Yearly.0001  10160  Drive 2  P0010SL9  sg6",
    "Yearly.0002  10164  Drive 3  P0011SL9  sg7",
    "",
    "File lookup summary: whatever",
  ].join("\n");
  assert.deepEqual(mod.protocolVolumes(two), ["Yearly.0001", "Yearly.0002"]);
});

test("protocolHasVolume cannot be qualified by text below the table", () => {
  // "Label" is the column header, not a volume; free text below the blank line
  // must never qualify a job.
  assert.equal(mod.protocolHasVolume(P12748, "Yearly.0001", "P0010SL9"), true);
  assert.equal(mod.protocolHasVolume(P12748, "Label", null), false);
  assert.equal(mod.protocolHasVolume(P12748, "directories", null), false);
  assert.equal(mod.protocolHasVolume(P12748, "WARNING", null), false);
});

test("renderLabel shows spanning marks without poolVolumes (bug B)", () => {
  // renderLabel no longer receives poolVolumes: a job's own volume list is the
  // pool's volume list (a job writes to one pool only).
  const md1 = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [{ id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-16 10:38", completion: "success", end: null, plan: "Yearly - 'localhost'", kbytes: 200, files: 2, volumes: ["Yearly.0001", "Yearly.0002"] }],
    plan: null,
  });
  assert.match(md1, /continues on Yearly\.0002/);
  const md2 = mod.renderLabel({
    volume: { id: "10164", label: "Yearly.0002", barcode: "P0011SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [{ id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-16 10:38", completion: "success", end: null, plan: "Yearly - 'localhost'", kbytes: 200, files: 2, volumes: ["Yearly.0001", "Yearly.0002"] }],
    plan: null,
  });
  assert.match(md2, /continued from Yearly\.0001/);
});

// --- Bug-fix tests: 1 (Volumes header), 2 (P5 completion), 3 (cancelled jobs) -

// Job 12746 verbatim: cancelled, completion exception, totalkbytes 8114846661,
// totalfiles 19817751 — the Tcl now keeps it and the TS lists it.
const P12746_CANCELLED = [
  "Full save of: /mnt/data-extern/Cloud/Seafile to pool Yearly.",
  "Client time: 02-Nov-2026 07:30:02.",
  "Recycle after 3650 days.",
  "",
  "                          Drives",
  "Name  Files & Folders  Size      Status                   ",
  "sg6   19817751         7.56 TiB  INCOMPLETE! (cancelled)  ",
  "",
  "",
  "USER CANCELLED OPERATION.",
  "                                                   Volumes",
  "Label        Id     Location  Barcode   Drive  ConfigBlkNo  Rewrites  WErrors    Recycle                     ",
  "Yearly.0001  10160  Slot  9   P0010SL9  sg6    none         460       0          30-Oct-2036 -> 30-Oct-2036  ",
  "Yearly.0002  10164  Slot 10   P0011SL9  sg6    6941705      74        0          03-Nov-2036",
].join("\n");

// Job 12748: P5 completion is warning-class (return code 42) but the protocol
// text carries no "Completion:" line — the walk's Job <id> completion is used.
const P12748_WARNING = [
  "Full save of: /mnt/data-intern/vmware/docker to pool Yearly.",
  "Client time: 02-Nov-2026 07:30:02.",
  "Job 12748 totalkbytes: 336781",
  "Job 12748 totalfiles: 336779",
  "",
  "                                               Volumes",
  "Label        Id     Location          Barcode   Drive  ConfigBlkNo  Rewrites  WErrors    Recycle      ",
  "Yearly.0001  10160  Drive 2::Slot  9  P0010SL9  sg6    none         0         0          30-Oct-2036   ",
  "",
  "File lookup summary (approximative): 45659 directories with 336779 files inspected",
].join("\n");

test("bug 1: parseProtocol reads the indented Volumes header (whole header line, not glued to head text)", () => {
  // The Tcl builds the protocol the way the spec describes: head (source, client
  // time) + newline + tail starting at the header line.
  const head = "Full save of: /mnt/data-extern/Cloud/Seafile to pool Yearly.\nClient time: 02-Nov-2026 07:30:02.";
  const tail = P12746_CANCELLED.split("\n").slice(P12746_CANCELLED.split("\n").findIndex((l) => l.trim() === "Volumes")).join("\n");
  const protocol = head + "\n" + tail;
  const p = mod.parseProtocol(protocol);
  assert.equal(p.source, "/data-extern/Cloud/Seafile");
  assert.deepEqual(p.volumes, ["Yearly.0001", "Yearly.0002"]);
  assert.equal(mod.protocolHasVolume(protocol, "Yearly.0001", "P0010SL9"), true);
});

test("bug 1: protocolVolumes reads the indented header directly (P5 indents it)", () => {
  assert.deepEqual(mod.protocolVolumes(P12746_CANCELLED), ["Yearly.0001", "Yearly.0002"]);
  assert.deepEqual(mod.protocolVolumes(P12748_WARNING), ["Yearly.0001"]);
});

test("bug 2: parseProtocol completion is null when the protocol has no Completion line; isWarningJob covers P5 return code", () => {
  const p = mod.parseProtocol(P12748_WARNING);
  assert.equal(p.completion, null);
  assert.equal(p.returnCode, null);
  // The walk supplies the authoritative completion via Job <id> completion.
  assert.equal(mod.isWarningJob("warning", null), true);
});

test("bug 3: cancelled job with data is listed, marked and counted", () => {
  const md = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [
      { id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-02 07:30", completion: "exception", status: "cancelled", end: null, plan: "Yearly - everything - 'localhost'", kbytes: 8114846661, files: 19817751, volumes: ["Yearly.0001", "Yearly.0002"] },
      { id: "12771", source: "/data-grave/vmware", saveType: "full", start: "2026-11-02 07:31", completion: "success", status: "completed", end: null, plan: "Yearly - everything - 'localhost'", kbytes: 100, files: 1, volumes: ["Yearly.0001"] },
    ],
    plan: null,
  });
  assert.match(md, /1 ok \/ 0 warning \/ 1 cancelled \/ 0 failed/);
  assert.match(md, /\| \/data-extern\/Cloud\/Seafile \| .* \(cancelled, incomplete, spans continues on Yearly\.0002\) \|/);
  assert.match(md, /spanning jobs counted in full/);
});

test("bug 3: cancelled job with 0 bytes is not listed", () => {
  const md = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [
      { id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-02 07:30", completion: "exception", status: "cancelled", end: null, plan: "Yearly - 'localhost'", kbytes: 0, files: 0, volumes: ["Yearly.0001"] },
    ],
    plan: null,
  });
  assert.doesNotMatch(md, /\/data-extern\/Cloud\/Seafile/);
  assert.match(md, /0 cancelled/);
});

test("bug 4: spanning job keeps full size with 'spans' mark and Size-line note", () => {
  const md = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [{ id: "12746", source: "/data-extern/Cloud/Seafile", saveType: "full", start: "2026-11-02 07:30", completion: "success", status: "completed", end: null, plan: "Yearly - 'localhost'", kbytes: 8114846661, files: 19817751, volumes: ["Yearly.0001", "Yearly.0002"] }],
    plan: null,
  });
  assert.match(md, /\| Size \| .*; spanning jobs counted in full \|/);
  assert.match(md, /spans continues on Yearly\.0002/);
});

test("bug 4: non-spanning job has no spans note", () => {
  const md = mod.renderLabel({
    volume: { id: "10160", label: "Yearly.0001", barcode: "P0010SL9", pool: "Yearly", mediatype: "TAPE", usedsize_kb: 0, dateexpires: null },
    jobs: [{ id: "12771", source: "/data-grave/vmware", saveType: "full", start: "2026-11-02 07:31", completion: "success", status: "completed", end: null, plan: "Yearly - 'localhost'", kbytes: 100, files: 1, volumes: ["Yearly.0001"] }],
    plan: null,
  });
  assert.doesNotMatch(md, /spanning jobs counted in full/);
  assert.doesNotMatch(md, /spans /);
});

test("labelScanScript uses valid Tcl for the Volumes header offset", () => {
  const s = mod.labelScanScript([1], "Yearly");
  assert.ok(s.includes("[expr {$nl + 1}]"), "expected [expr {$nl + 1}] in script");
  assert.ok(!s.includes("set volidx $nl + 1"), "invalid 'set volidx $nl + 1' must be gone");
});

test("labelScanScript keeps short protocols whole (no split table)", () => {
  const s = mod.labelScanScript([1], "Yearly");
  assert.ok(s.includes("[string length $p] <= 1900"), "short-protocol guard missing");
  assert.ok(s.includes("elseif {$volidx <= 400}"), "header-at-head branch missing");
});

// Run the generated scan script against a stub P5 (tclsh) and assert the
// returned protocol text carries exactly one "Volumes" header line — the old
// head/tail split cut short protocols in two and repeated the table (job 12769).
test("generated scan script returns the Volumes table exactly once (tclsh stub)", async () => {
  const tclsh = await which("tclsh");
  if (!tclsh) return; // skip when tclsh is missing

  // ~740-char protocol, indented "Volumes" header at char ~330 — the old code
  // cut head at 400 (already holding the header + half a data row) and tail
  // repeated the table.
  const proto = [
    "Full save of: /mnt/data-extern/Shared to pool Yearly.",
    "Client time: 16-Nov-2026 10:38:32.",
    "Job 12769 totalkbytes: 250000",
    "Job 12769 totalfiles: 120",
    ...Array.from({ length: 12 }, (_, i) => `filler line ${i} padding padding padding padding`),
    "",
    "Volumes",
    "Label         Id     Location                               Barcode   Drive",
    "Yearly.0001   10171  Drive 2 (holding medium from Slot  8)  P0007SL9  sg6",
    "Yearly.0002   10172  Drive 3 (holding medium from Slot  9)  P0008SL9  sg7",
    "",
    "File lookup summary: nothing to report.",
  ].join("\n");

  const script = [
    `proc Job {i m} {`,
    `  if {$m eq "status"} {return "completed"}`,
    `  if {$m eq "describe"} {return "backup data - 'localhost' (Yearly) - 'localhost'"}`,
    `  if {$m eq "protocol"} {return {${proto}}}`,
    `  return ""`,
    `}`,
    mod.labelScanScript([12769], "Yearly"),
    `puts $r`,
  ].join("\n");

  const out = await runTclsh(tclsh, script);
  // The scan returns one Tcl list per job; the protocol text is the last element.
  assert.ok(out.includes("12769"), "scan returned no job row");
  const headerCount = out.split("\n").filter((l) => l.trim() === "Volumes").length;
  assert.equal(headerCount, 1, `expected exactly one "Volumes" line, got ${headerCount}`);
});

async function which(cmd) {
  try {
    const { stdout } = await execFileAsync("which", [cmd]);
    const p = stdout.trim();
    return p ? p : null;
  } catch {
    return null;
  }
}

async function runTclsh(bin, script) {
  // tclsh waits on stdin forever when fed via a pipe here; write the script to
  // a temp file, run it as an argument with stdin closed, and cap the run.
  const tmp = join(tmpdir(), `tapelabel-scan-${process.pid}.tcl`);
  try {
    writeFileSync(tmp, script);
    const { stdout, stderr } = await execFileAsync(bin, [tmp], { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    if (stderr.trim()) throw new Error(`tclsh: ${stderr}`);
    return stdout;
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}
