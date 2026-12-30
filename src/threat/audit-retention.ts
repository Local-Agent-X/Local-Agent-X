// How long the signed trail is kept. Every tool call is on it, so without this
// it only grows.
//
// It is cleared a whole day at a time: each day's file is a chain of its own,
// so the days that stay still verify, where taking rows out of one would read
// as tampering. The clearing is written on the trail before anything is
// deleted, so days missing from the front are accounted for by a signed row.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { anchorPathFor, firstOfLastDays, listAuditFiles } from "./audit-crypto.js";
import { getSharedAuditTrail } from "./audit-trail.js";

export const DEFAULT_AUDIT_DAYS = 365;

/** Days of the trail to keep, today included. LAX_AUDIT_RETENTION_DAYS sets it;
 *  0 keeps everything, and so does a value that is not a count of days: a
 *  typing mistake must not delete a log. */
export function auditDaysKept(raw = process.env.LAX_AUDIT_RETENTION_DAYS): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_AUDIT_DAYS;
  const days = Number(raw);
  return Number.isInteger(days) && days > 0 ? days : 0;
}

/** Delete the days of `<dataDir>/audit` older than the ones kept. */
export async function clearOldAuditDays(dataDir: string, keep = auditDaysKept()): Promise<{ cleared: string[]; failed: string[] }> {
  const cleared: string[] = [];
  const failed: string[] = [];
  if (keep === 0) return { cleared, failed };
  const from = firstOfLastDays(keep);
  const old = listAuditFiles(join(dataDir, "audit")).filter((f) => f.date < from).reverse();
  if (old.length === 0) return { cleared, failed };

  getSharedAuditTrail(dataDir).record({
    sessionId: "system",
    event: "audit_days_cleared",
    decision: "allow",
    reason: `Clearing ${old.length} day(s) of this log older than ${keep} days: ${old[0].date} to ${old[old.length - 1].date}.`,
  });
  for (const { date, path } of old) {
    try {
      // The entries last: they are what lists a day, so one cut off here is
      // found again on the next pass.
      await rm(anchorPathFor(path), { force: true });
      await rm(path, { force: true });
      cleared.push(date);
    } catch {
      failed.push(date);
    }
  }
  return { cleared, failed };
}
