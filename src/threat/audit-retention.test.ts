import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAuditFiles } from "./audit-crypto.js";
import { auditDaysKept, clearOldAuditDays } from "./audit-retention.js";
import { CryptoAuditTrail, getSharedAuditTrail } from "./audit-trail.js";

let dir: string;
const keyBefore = process.env.LAX_AUDIT_KEY;
const audit = () => join(dir, "audit");
const dates = () => listAuditFiles(audit()).map((f) => f.date);
/** A real signed day, written as the trail writes it. */
function writeDay(date: string): void {
  vi.setSystemTime(new Date(`${date}T12:00:00Z`));
  const trail = new CryptoAuditTrail(dir);
  for (const reason of ["one", "two"]) trail.record({ sessionId: "s", event: "tool_executed", decision: "allow", reason });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  process.env.LAX_AUDIT_KEY = "test-audit-retention-key-0123456789abcdef";
  dir = mkdtempSync(join(tmpdir(), "lax-audit-retention-"));
});
afterEach(() => {
  vi.useRealTimers();
  if (keyBefore === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = keyBefore;
  rmSync(dir, { recursive: true, force: true });
});

describe("clearing old days of the signed trail", () => {
  it("keeps the days asked for, today included; every day left still verifies, and the clearing is on record", async () => {
    for (const d of ["2026-10-01", "2026-11-30", "2026-12-01", "2026-12-29"]) writeDay(d);
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    expect(await clearOldAuditDays(dir, 30)).toEqual({ cleared: ["2026-10-01", "2026-11-30"], failed: [] });

    expect(dates()).toEqual(["2026-12-30", "2026-12-29", "2026-12-01"]);
    for (const { path, date } of listAuditFiles(audit())) expect(CryptoAuditTrail.verify(path), date).toMatchObject({ valid: true, anchorChecked: true });
    expect(readdirSync(audit()).filter((n) => /2026-1[01]-/.test(n))).toEqual([]);
    expect(existsSync(join(audit(), ".hmac-v1.marker"))).toBe(true);
    expect(getSharedAuditTrail(dir).getRecent(1)[0]).toMatchObject({ event: "audit_days_cleared", reason: expect.stringContaining("2026-10-01 to 2026-11-30") });
  });

  it("keeps a year unless told otherwise", async () => {
    for (const d of ["2025-12-30", "2025-12-31", "2026-07-15"]) writeDay(d);
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    expect(await clearOldAuditDays(dir)).toEqual({ cleared: ["2025-12-30"], failed: [] });
  });

  it("does and records nothing when no day is old enough", async () => {
    writeDay("2026-12-29");
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    expect(await clearOldAuditDays(dir)).toEqual({ cleared: [], failed: [] });
    expect(dates()).toEqual(["2026-12-29"]);
  });

  it("deletes nothing when told to keep everything, or told something that is no count of days", async () => {
    writeDay("2025-01-01");
    vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
    for (const raw of ["0", "-5", "thirty", "1.5", "NaN"]) {
      expect(auditDaysKept(raw), raw).toBe(0);
      await clearOldAuditDays(dir, auditDaysKept(raw));
    }
    expect(dates()).toEqual(["2025-01-01"]);
    expect([auditDaysKept(undefined), auditDaysKept(""), auditDaysKept("90")]).toEqual([365, 365, 90]);
  });
});
