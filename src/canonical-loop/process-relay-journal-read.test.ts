import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const priorAuditKey = process.env.LAX_AUDIT_KEY;
process.env.LAX_AUDIT_KEY = "relay-journal-read-test-key";

const verifiedRecords = vi.hoisted(() => ({ count: 0 }));
vi.mock("./process-relay-contract.js", async importOriginal => {
  const original = await importOriginal<typeof import("./process-relay-contract.js")>();
  return {
    ...original,
    verifyRelayRecord: (...args: Parameters<typeof original.verifyRelayRecord>) => {
      verifiedRecords.count++;
      return original.verifyRelayRecord(...args);
    },
  };
});

const { createRelayGeneration, createRelayRecord } = await import("./process-relay-contract.js");
const { forgetVerifiedRelayJournal, readVerifiedRelayJournal } = await import("./process-relay-journal-read.js");

const dir = mkdtempSync(join(tmpdir(), "lax-relay-read-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  if (priorAuditKey === undefined) delete process.env.LAX_AUDIT_KEY;
  else process.env.LAX_AUDIT_KEY = priorAuditKey;
});
beforeEach(() => { verifiedRecords.count = 0; });

const claim = {
  schemaVersion: 1 as const,
  opId: "op-relay-read",
  backendId: "local-process",
  targetId: "canonical-worker-process-v1",
  placementRevision: 1,
  token: "token-1",
  pid: 4242,
  processStartedAt: "2026-12-12T00:00:00.000Z",
  heartbeatAt: "2026-12-12T00:00:00.000Z",
};

/** A journal file of `count` chained stream records, and a writer for more. */
function journal(name: string, count: number) {
  const sealed = createRelayGeneration(claim, "session-read", "2026-12-12T00:00:01.000Z");
  const path = join(dir, `${name}.jsonl`);
  let previous = sealed.mac;
  let cursor = 0;
  const line = () => {
    const record = createRelayRecord(sealed.generation, ++cursor, "stream-chunk", { delta: `piece ${cursor}` }, previous);
    previous = record.mac;
    return `${JSON.stringify(record)}\n`;
  };
  writeFileSync(path, `${JSON.stringify(sealed)}\n${Array.from({ length: count }, line).join("")}`);
  return { path, append: () => appendFileSync(path, line()), read: () => readVerifiedRelayJournal(path, () => path) };
}

describe("readVerifiedRelayJournal", () => {
  it("verifies only the records written since the last read", () => {
    const j = journal("grows", 300);
    expect(j.read().records).toHaveLength(300);
    expect(verifiedRecords.count).toBe(300);
    verifiedRecords.count = 0;
    j.append();
    const after = j.read();
    expect(after.records).toHaveLength(301);
    expect(after.records[300].cursor).toBe(301);
    expect(verifiedRecords.count).toBe(1);
    verifiedRecords.count = 0;
    expect(j.read().records).toHaveLength(301);
    expect(verifiedRecords.count).toBe(0);
  });

  it("still refuses an edit inside records it already verified", () => {
    const j = journal("tampered", 20);
    j.read();
    const raw = readFileSync(j.path, "utf8");
    writeFileSync(j.path, raw.replace('"piece 3"', '"piece 9"'));
    expect(() => j.read()).toThrow("integrity");
  });

  it("verifies a shorter or rewritten file from the start", () => {
    const j = journal("rewritten", 10);
    j.read();
    const lines = readFileSync(j.path, "utf8").split("\n").filter(Boolean);
    writeFileSync(j.path, `${lines.slice(0, 6).join("\n")}\n`);
    verifiedRecords.count = 0;
    expect(j.read().records).toHaveLength(5);
    expect(verifiedRecords.count).toBe(5);
  });

  it("refuses a partial tail and a journal at the wrong path", () => {
    const j = journal("partial", 3);
    appendFileSync(j.path, '{"cursor":');
    expect(() => j.read()).toThrow("partial process relay journal tail");
    const moved = journal("moved", 2);
    forgetVerifiedRelayJournal(moved.path);
    expect(() => readVerifiedRelayJournal(moved.path, () => join(dir, "elsewhere.jsonl"))).toThrow("path mismatch");
  });
});
