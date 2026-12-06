import type { Level } from "./restops.js";

/** Max age of the external nightly recovery build before health warns. */
export const RECOVERY_MAX_AGE_HOURS = 36;

/** Last `RESULT:` line of check-result.txt, or null. */
export const lastResultLine = (text: string): string | null => {
  const m = text.split("\n").map((l) => l.trim()).filter((l) => /^RESULT:/.test(l));
  return m.length ? m[m.length - 1] : null;
};

/** Pure decision: age of BUILT-AT in hours (null = missing) and the last RESULT line (null = missing). */
export function recoveryDecision(ageHours: number | null, resultLine: string | null): { level: Level; reason: string } {
  if (ageHours === null) return { level: "warn", reason: "BUILT-AT missing or unreadable" };
  const age = Math.floor(ageHours);
  if (ageHours > RECOVERY_MAX_AGE_HOURS) return { level: "warn", reason: `recovery package is ${age} h old (limit ${RECOVERY_MAX_AGE_HOURS} h)` };
  if (resultLine === null) return { level: "warn", reason: `built ${age} h ago, check-result.txt has no RESULT line` };
  if (/FAILED/i.test(resultLine)) return { level: "warn", reason: `built ${age} h ago, check: ${resultLine}` };
  return { level: "ok", reason: `built ${age} h ago, check: ${resultLine}` };
}
