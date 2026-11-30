import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fingerprintLedger } from "./fingerprint-ledger.js";

const dirs: string[] = [];
const dataDir = () => { const dir = mkdtempSync(join(tmpdir(), "lax-fingerprint-ledger-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("machine-local fingerprint ledger", () => {
  it("approves only the exact fingerprint for a name, and withdraws it", () => {
    const dir = dataDir();
    const ledger = fingerprintLedger("test-ledger.json");
    expect(ledger.isApproved(dir, "one", "a")).toBe(false);
    ledger.set(dir, "one", "a");
    expect(ledger.isApproved(dir, "one", "a")).toBe(true);
    expect(ledger.isApproved(dir, "one", "b")).toBe(false);
    expect(ledger.isApproved(dir, "two", "a")).toBe(false);
    ledger.set(dir, "one", "b");
    expect(ledger.isApproved(dir, "one", "a")).toBe(false);
    ledger.set(dir, "one", null);
    expect(ledger.isApproved(dir, "one", "b")).toBe(false);
    expect(ledger.path(dir)).toBe(join(dir, "test-ledger.json"));
  });

  it("keeps two ledgers in their own files", () => {
    const dir = dataDir();
    fingerprintLedger("first.json").set(dir, "same", "f");
    expect(fingerprintLedger("second.json").isApproved(dir, "same", "f")).toBe(false);
  });

  it("treats prototype-shaped names as ordinary keys", () => {
    const dir = dataDir();
    const ledger = fingerprintLedger("special.json");
    for (const name of ["__proto__", "constructor", "toString"]) {
      expect(ledger.isApproved(dir, name, "x")).toBe(false);
      ledger.set(dir, name, "x");
      expect(ledger.isApproved(dir, name, "x")).toBe(true);
    }
    const saved = JSON.parse(readFileSync(ledger.path(dir), "utf8")) as { approved: Record<string, unknown> };
    expect(Object.keys(saved.approved).sort()).toEqual(["__proto__", "constructor", "toString"]);
  });

  it("keeps a caller's detail with the approval, and drops it with the approval", () => {
    const dir = dataDir();
    const ledger = fingerprintLedger<{ parts: Record<string, string> }>("detail.json");
    expect(ledger.approval(dir, "one")).toBeUndefined();
    ledger.set(dir, "one", "f1", { parts: { a: "x" } });
    expect(ledger.approval(dir, "one")).toMatchObject({ fingerprint: "f1", detail: { parts: { a: "x" } } });
    expect(ledger.isApproved(dir, "one", "f1")).toBe(true);
    ledger.set(dir, "one", "f2");
    expect(ledger.approval(dir, "one")).not.toHaveProperty("detail");
    ledger.set(dir, "one", null);
    expect(ledger.approval(dir, "one")).toBeUndefined();
    expect(ledger.approval(dir, "__proto__")).toBeUndefined();
  });

  it("fails closed on a malformed ledger", () => {
    const dir = dataDir();
    const ledger = fingerprintLedger("broken.json");
    writeFileSync(ledger.path(dir), "{ not json", "utf8");
    expect(ledger.isApproved(dir, "one", "a")).toBe(false);
  });
});
