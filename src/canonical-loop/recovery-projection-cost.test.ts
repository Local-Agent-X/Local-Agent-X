/**
 * What recovering one long op costs. Recovery re-projects every committed turn,
 * and each projection used to re-read the op's turns (fresh cache per turn, and
 * again to total its token usage), its event log per message and its session's
 * action ledger. On 2026-12-12 a 1,532-turn chat op left mid-turn by a restart
 * held the server's main thread for minutes on every boot. A pass now parses
 * each turn once, and a second pass changes nothing.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../ops/types.js";

const prevLaxDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-recovery-cost-"));
process.env.LAX_DATA_DIR = dataDir;
afterAll(() => {
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const { publishTurnCommit, _setTurnReadHookForTests } = await import("./turn-commit-store.js");
const { reconcilePublishedTurnCommitsForRecovery } = await import("./checkpoint.js");
const { readCanonicalEvents } = await import("./store.js");
const { readSessionActions } = await import("../ops/action-ledger.js");
const { writeOp, readOp } = await import("../ops/op-store.js");
const { opMessagesPath } = await import("./schema.js");

const SESSION = "sess-recovery-cost";
const TURNS = 40;

function seedOp(id: string): void {
  writeOp({
    id, type: "chat_turn", task: "chat", contextPack: {} as Op["contextPack"],
    lane: "interactive" as Op["lane"], retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000] },
    ownerId: "u", visibility: "private" as Op["visibility"], status: "running" as Op["status"],
    createdAt: new Date().toISOString(), attemptCount: 0,
    canonical: { flagValue: true, state: "running", sessionId: SESSION, leaseOwner: null, leaseExpiresAt: null } as Op["canonical"],
  });
  writeFileSync(opMessagesPath(id), "\n", "utf-8");
  for (let turnIdx = 0; turnIdx < TURNS; turnIdx++) {
    publishTurnCommit({
      schemaVersion: 1,
      turn: {
        opId: id, turnIdx,
        providerState: { adapterName: "test", adapterVersion: "1", providerPayload: { usageInputTokens: 10, usageOutputTokens: 2 } },
        toolCallSummary: [{ tool: "read", argsHash: `h${turnIdx}`, resultStatus: "ok", durationMs: 1 }], terminalReason: null, redirectConsumed: false,
        createdAt: new Date().toISOString(),
      } as never,
      messages: [0, 1].map((seqInTurn) => ({
        messageId: `msg-${turnIdx}-${seqInTurn}`, opId: id, turnIdx, seqInTurn,
        role: seqInTurn === 0 ? "user" : "assistant", content: `turn ${turnIdx}`,
        createdAt: new Date().toISOString(),
      })) as never,
      projection: { opType: "chat_turn", task: "chat", sessionId: SESSION },
    });
  }
}

function countArtifactReads(fn: () => void): number {
  let n = 0;
  _setTurnReadHookForTests((point) => { if (point === "artifact") n++; });
  try { fn(); } finally { _setTurnReadHookForTests(null); }
  return n;
}

describe("recovering a long op", () => {
  const opId = "op_recovery_cost";
  seedOp(opId);

  it("projects every turn once: one turn event per turn, each message once, one ledger row per turn", () => {
    expect(reconcilePublishedTurnCommitsForRecovery(opId)).toBe(true);
    const events = readCanonicalEvents(opId);
    expect(events.filter((e) => e.type === "turn_committed")).toHaveLength(TURNS);
    expect(events.filter((e) => e.type === "message_appended")).toHaveLength(TURNS * 2);
    expect(readSessionActions(SESSION).filter((r) => r.opId === opId)).toHaveLength(TURNS);
    expect(readOp(opId)?.canonical?.currentTurnIdx).toBe(TURNS - 1);
    // The last turn's usage is the op's total so far, as an owned commit reports it.
    const last = events.filter((e) => e.type === "turn_committed").at(-1)?.body as { usage?: { totalTokens?: number } };
    expect(last.usage?.totalTokens).toBe(TURNS * 12);
  });

  it("a second pass, the boot after a crash, parses each turn once and writes nothing new", () => {
    const before = readCanonicalEvents(opId).length;
    const reads = countArtifactReads(() => { reconcilePublishedTurnCommitsForRecovery(opId); });
    // One read per turn for the pass, plus the op's turns once more for nothing:
    // anything near TURNS * TURNS / 2 is the quadratic walk this pins.
    expect(reads).toBe(TURNS);
    expect(readCanonicalEvents(opId)).toHaveLength(before);
    expect(readSessionActions(SESSION).filter((r) => r.opId === opId)).toHaveLength(TURNS);
  });
});
