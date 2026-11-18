/**
 * Location markers of the restore browser: where a file or folder can be restored from. Pure functions, no imports — the web
 * server (web/src/server.ts) and the tests run the same combination logic against fake inputs.
 *
 * A set entry lives in one tar; that tar can be on disk and/or on tape (in the library or offline), both at once. The old marker
 * answered "disk" as soon as the tar was on disk and never looked at tape, so laptop files that are also on tape showed "disk"
 * only. Every location is listed now: "disk + tape (BPE401, P0007SL9)", "tape only (...)", "disk only", "tape offline only (...)".
 */

export type VolLike = { barcode: string; label: string; where: string };

export interface Mark {
  /** badge text, e.g. "disk + tape (BPE401, P0007SL9)" */
  text: string;
  /** colour class of the badge */
  cls: "ok" | "warn" | "bad";
  kind: "disk+tape" | "disk" | "tape" | "offline" | "none";
  codes: string[];
}

const volCode = (v: VolLike): string => v.barcode || v.label || "?";
/** a volume is reachable now when it sits in a library slot or a drive ("not in the library" says otherwise) */
export const inLibrary = (v: VolLike): boolean => /slot|drive/.test(v.where) && !/not in/.test(v.where);

/** Marker of one set entry from its tar: on disk and/or tape. `taped === null` = not looked up (beyond the per-page cap). */
export function fileMark(disk: boolean, taped: VolLike[] | null): Mark {
  if (taped === null) return disk ? { text: "disk + tape ?", cls: "warn", kind: "disk", codes: [] } : { text: "tape ?", cls: "warn", kind: "none", codes: [] };
  const codes = [...new Set(taped.map(volCode))];
  if (disk && taped.length === 0) return { text: "disk only", cls: "warn", kind: "disk", codes: [] };
  if (disk) return inLibraryAll(taped) ? { text: `disk + tape (${codes.join(", ")})`, cls: "ok", kind: "disk+tape", codes } : { text: `disk + tape offline (${codes.join(", ")})`, cls: "warn", kind: "disk+tape", codes };
  if (taped.length === 0) return { text: "no copy known", cls: "warn", kind: "none", codes: [] };
  return inLibraryAll(taped) ? { text: `tape only (${codes.join(", ")})`, cls: "ok", kind: "tape", codes } : { text: `tape offline only (${codes.join(", ")})`, cls: "bad", kind: "offline", codes };
}

/** all volumes reachable now, or at least one of them (one tape in the library is enough to restore) */
const inLibraryAll = (vs: VolLike[]): boolean => vs.some(inLibrary);

export type TarLoc = { disk: boolean; taped?: VolLike[] | null };

/** Aggregate marker of a folder over the distinct tars holding its files. `null` taped = not looked up -> "?". */
export function folderMark(tars: TarLoc[]): Mark {
  if (tars.length === 0) return { text: "no copy known", cls: "warn", kind: "none", codes: [] };
  const unknown = tars.filter((t) => t.disk && t.taped === null).length;
  const notOnTape = tars.filter((t) => !t.taped || (t.taped.length === 0 && t.disk)).length;
  const offlineOnly = tars.filter((t) => t.taped && t.taped.length > 0 && !t.taped.some(inLibrary) && !t.disk).length;
  const codes = [...new Set(tars.flatMap((t) => (t.taped ?? []).map(volCode)))];
  if (unknown) return { text: `? (${unknown} tape lookup(s) skipped)`, cls: "warn", kind: "none", codes };
  if (notOnTape === tars.length) return tars.every((t) => t.disk) ? { text: "disk only", cls: "warn", kind: "disk", codes: [] } : { text: "no copy known", cls: "warn", kind: "none", codes: [] };
  if (notOnTape > 0) return { text: `partly disk only (${notOnTape} of ${tars.length} tar(s) not on tape)`, cls: "warn", kind: "disk+tape", codes };
  const allDisk = tars.every((t) => t.disk);
  if (offlineOnly === tars.length) return { text: `tape offline (${codes.join(", ")})`, cls: "bad", kind: "offline", codes };
  if (offlineOnly > 0) return { text: `partly offline (${offlineOnly} of ${tars.length} tar(s) only on offline tape)`, cls: "bad", kind: "offline", codes };
  return allDisk ? { text: `disk + tape (${codes.join(", ")})`, cls: "ok", kind: "disk+tape", codes } : { text: `tape (${codes.join(", ")})`, cls: "ok", kind: "tape", codes };
}

/** Restore hint of a folder from its tars and the volumes they need (for the restore card). */
export function folderRestoreHint(tars: ({ name: string; files: number } & TarLoc)[]): string {
  if (tars.length === 0) return "empty at that point in time";
  const onDisk = tars.filter((t) => t.disk);
  const offDisk = tars.filter((t) => !t.disk);
  const parts: string[] = [];
  if (onDisk.length) parts.push(`${onDisk.length} tar(s) on disk (${onDisk.reduce((a, t) => a + t.files, 0)} file(s))`);
  for (const t of offDisk) {
    const codes = [...new Set((t.taped ?? []).map(volCode))];
    parts.push(t.taped === undefined || t.taped === null ? `${t.name}: tape not looked up` : codes.length ? `${t.name}: tape ${codes.join(", ")}${t.taped.some(inLibrary) ? "" : " (offline)"}` : `${t.name}: no copy known`);
  }
  const needed = [...new Set(offDisk.flatMap((t) => (t.taped ?? []).filter(inLibrary).map(volCode)))];
  return parts.join("; ") + (offDisk.length ? `; tape(s) to load: ${needed.join(", ") || "none in the library"}` : "; no tape needed");
}

/**
 * Aggregate marker of a P5 folder from the volumes of its entries (the volumes already collected cheaply).
 * A P5 backup is tape-only by nature; unknown volume state shows "?".
 */
export function p5FolderMark(vols: VolLike[]): Mark {
  if (vols.length === 0) return { text: "tape (P5)", cls: "ok", kind: "tape", codes: [] };
  const codes = [...new Set(vols.map(volCode))];
  const unknown = vols.filter((v) => v.where === "").length;
  if (unknown) return { text: `tape (P5) ? (${codes.join(", ")})`, cls: "warn", kind: "none", codes };
  return vols.some(inLibrary) ? { text: `tape (P5): ${codes.join(", ")}`, cls: "ok", kind: "tape", codes } : { text: `tape offline (P5): ${codes.join(", ")}`, cls: "bad", kind: "offline", codes };
}
