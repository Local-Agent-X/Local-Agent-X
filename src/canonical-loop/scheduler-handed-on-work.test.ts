// The work an approved caller's turn hands on (a worker, a sub-agent, a
// build), through the real scheduler and op store: it counts against the
// caller's turns for the day as it launches, never starts once the caller is
// no longer served (mcp-serve/handed-on-admission.ts, registered as the
// scheduler's caller admission), fails alone when it cannot be counted, and is
// cancelled when this machine stops serving the caller
// (mcp-serve/handed-on-work.ts). The build manager is replaced, so a build is
// a row in its list.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op, OpStartedByOther } from "../ops/types.js";
import type { Adapter } from "./adapter-contract.js";
import type { ExecutionBackend, ExecutionBackendStartRequest } from "./execution-backend.js";

const builds = vi.hoisted(() => ({ active: [] as Array<{ opId: string }>, stopRun: vi.fn((_opId: string, _stop: string) => true) }));
vi.mock("../auto-build/orchestrator/manager.js", () => ({ listActive: () => builds.active, stopRun: builds.stopRun }));
type ProgramMatch = (p: { startedBy?: string; startedAt: number }) => boolean;
const programs = vi.hoisted(() => ({ kill: vi.fn((_match: (p: { startedBy?: string; startedAt: number }) => boolean) => 0) }));
vi.mock("../tools/process-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/process-session.js")>()),
  killSessionsWhere: programs.kill,
}));

const previousDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-handed-on-"));
process.env.LAX_DATA_DIR = dataDir;

const { canonicalLoopEntry, registerAdapterForOp, resetCanonicalRuntime } = await import("./index.js");
const { _setExecutionBackendResolverForTest, enqueueOp, pumpScheduler, registerCallerWorkAdmission, resetScheduler } = await import("./scheduler.js");
const { readCanonicalEvents } = await import("./store.js");
const { readOp, writeOp } = await import("../ops/op-store.js");
const { readMcpServeConfig, writeMcpServeConfig } = await import("../mcp-serve/config.js");
const { issuePeerToken, revokePeer } = await import("../mcp-serve/peer-auth.js");
const { _resetPeerActivityForTest, _setPeerActivityForTest, peerActivity, recordPeerTurnStarted, recordPeerWorkStarted } = await import("../mcp-serve/activity.js");
const { admitHandedOnWork } = await import("../mcp-serve/handed-on-admission.js");
const { writePeerTaskRecord } = await import("../mcp-serve/peer-task-store.js");
const { peerSessionId } = await import("../mcp-serve/peer-session.js");
const { keepBuildStarter } = await import("../auto-build/orchestrator/build-starters.js");

const adapter = { name: "handed-on", version: "1" } as Adapter;

class RecordingBackend implements ExecutionBackend {
  readonly id = "handed-on-test";
  readonly adapterProvisioning = "parent" as const;
  readonly settles: Array<() => void> = [];
  readonly starts = vi.fn((_request: ExecutionBackendStartRequest) => ({ done: new Promise<void>((ok) => { this.settles.push(ok); }) }));
  place(op: Op) { return { targetId: `target-${op.id}`, disposition: "ready" as const }; }
  acceptsPlacement(): boolean { return true; }
  start(request: ExecutionBackendStartRequest): { done: Promise<void> } { return this.starts(request); }
  settleAll(): void { for (const ok of this.settles) ok(); }
}

let k = 0;
function makeOp(startedBy: OpStartedByOther | undefined, type = "freeform"): Op {
  const task = `handed on ${k}`;
  return {
    id: `op-handed-${process.pid}-${k++}`, type, task, model: "test-model",
    contextPack: {
      task: { description: task, successCriteria: [], constraints: [], notWhatToRedo: [] },
      context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
      capabilities: {},
      budget: { maxIterations: 4, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
      routing: { lane: "interactive" },
      secrets: { allowed: [] },
    },
    lane: "interactive", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] }, ownerId: "test", visibility: "private",
    status: "pending", createdAt: new Date().toISOString(), attemptCount: 0,
    ...(startedBy ? { startedBy } : {}),
  } as Op;
}

let backend: RecordingBackend;
function submit(op: Op): Op {
  writeOp(op);
  registerAdapterForOp(op.id, () => adapter);
  canonicalLoopEntry(op);
  return op;
}

const stampOf = (peer: { id: string }, task = "ptask_1"): OpStartedByOther => ({ who: "other", by: "Agent X on Office PC", peerId: peer.id, peerTask: task });

/** The op as the entry leaves it, queued, but not yet in the scheduler's queue. */
function queuedUnpumped(op: Op): Op {
  op.canonical = { flagValue: true, state: "queued", leaseOwner: null, leaseExpiresAt: null, cancelRequestedAt: null, pauseRequestedAt: null };
  writeOp(op);
  registerAdapterForOp(op.id, () => adapter);
  return op;
}

/** The code of the error the op failed with. */
const failureCode = (op: Op): unknown =>
  readCanonicalEvents(op.id).filter((e) => e.type === "error").map((e) => (e.body as { code?: string }).code).at(-1);

let unregister: () => void;
beforeEach(() => {
  unregister = registerCallerWorkAdmission(admitHandedOnWork);
  _setPeerActivityForTest({ dir: mkdtempSync(join(dataDir, "activity-")) });
  backend = new RecordingBackend();
  _setExecutionBackendResolverForTest(() => backend);
  writeMcpServeConfig({ enabled: true, port: 47_000, peers: [] });
  builds.active = [];
  builds.stopRun.mockClear();
});
afterEach(() => {
  unregister();
  backend.settleAll();
  resetScheduler();
  resetCanonicalRuntime();
  _resetPeerActivityForTest();
});
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("a run a caller's turn handed on", () => {
  it("counts once against the caller's day as it starts, carrying the ask it came from", async () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    const op = submit(makeOp(stampOf(peer, "ptask_from")));
    await vi.waitFor(() => expect(backend.starts).toHaveBeenCalledTimes(1));
    expect(admitHandedOnWork(op)).toBeNull();
    expect(peerActivity().filter((r) => r.peerId === peer.id)).toEqual([
      expect.objectContaining({ event: "handed_on", op: op.id, task: "ptask_from" }),
    ]);
  });

  it("is refused once the day's turns are used, asks and handed-on runs together, and then so are the caller's asks", async () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    writeMcpServeConfig({ ...readMcpServeConfig(), peers: readMcpServeConfig().peers.map((p) => (p.id === peer.id ? { ...p, turnsPerDay: 2 } : p)) });
    expect(recordPeerTurnStarted(peer, { task: "ptask_a", thread: "t", messageChars: 1 }, 2)).toBe(true);
    submit(makeOp(stampOf(peer)));
    await vi.waitFor(() => expect(backend.starts).toHaveBeenCalledTimes(1));
    const over = submit(makeOp(stampOf(peer)));
    await vi.waitFor(() => expect(readOp(over.id)?.canonical?.state).toBe("failed"));
    expect(backend.starts).toHaveBeenCalledTimes(1);
    expect(recordPeerTurnStarted(peer, { task: "ptask_b", thread: "t", messageChars: 1 }, 2)).toBe(false);
    expect(admitHandedOnWork(makeOp(stampOf(peer)))).toMatchObject({ code: "caller_daily_limit" });
  });

  it("never starts once the caller is revoked or serving is off", async () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    revokePeer(peer.id);
    const revoked = submit(makeOp(stampOf(peer)));
    await vi.waitFor(() => expect(readOp(revoked.id)?.canonical?.state).toBe("failed"));
    const { peer: other } = issuePeerToken("local-app", "Staff Hub");
    writeMcpServeConfig({ ...readMcpServeConfig(), enabled: false });
    expect(admitHandedOnWork(makeOp(stampOf(other)))).toMatchObject({ code: "caller_not_served" });
    expect(backend.starts).not.toHaveBeenCalled();
    expect(peerActivity()).toEqual([]);
  });

  it("is the only work counted: the caller's own chat turn, the owner's work and a bridge contact's are not", () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    expect(admitHandedOnWork(makeOp(stampOf(peer), "chat_turn"))).toBeNull();
    expect(admitHandedOnWork(makeOp(undefined))).toBeNull();
    expect(admitHandedOnWork(makeOp({ who: "other", by: "a WhatsApp message from Sam" }))).toBeNull();
    expect(peerActivity()).toEqual([]);
  });

  // An ask the turn handed to a background worker in place of answering it
  // (routes/chat/delegation-handoff.ts) was counted when it started: the
  // worker is the ask's own run, named as the task's op before it queues.
  it("is not counted again when it is the worker the ask's own turn handed its message to", async () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    const task = `ptask_${"a".repeat(24)}`;
    const op = makeOp(stampOf(peer, task));
    const now = new Date().toISOString();
    writePeerTaskRecord({ schemaVersion: 1, task, peerId: peer.id, thread: "t", sessionId: "peer-x-t", status: "running", opId: op.id, startedAt: now, updatedAt: now });
    submit(op);
    await vi.waitFor(() => expect(backend.starts).toHaveBeenCalledTimes(1));
    const other = submit(makeOp(stampOf(peer, task)));
    await vi.waitFor(() => expect(backend.starts).toHaveBeenCalledTimes(2));
    expect(peerActivity().filter((r) => r.peerId === peer.id)).toEqual([expect.objectContaining({ event: "handed_on", op: other.id })]);
  });
});

describe("the count of a run launched again", () => {
  it("is once across midnight, and again more than a day later", () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    let clock = new Date(2026, 11, 1, 23, 59).getTime();
    _setPeerActivityForTest({ clock: () => clock });
    const work = { op: "op-waited", task: "ptask_1", thread: "t" };
    expect(recordPeerWorkStarted(peer, work, 5)).toBe(true);
    clock = new Date(2026, 11, 2, 0, 1).getTime();
    expect(recordPeerWorkStarted(peer, work, 5)).toBe(true);
    expect(peerActivity().filter((r) => r.op === "op-waited")).toHaveLength(1);
    clock = new Date(2026, 11, 4, 9, 0).getTime();
    expect(recordPeerWorkStarted(peer, work, 5)).toBe(true);
    expect(peerActivity().filter((r) => r.op === "op-waited")).toHaveLength(2);
  });
});

describe("a caller's run whose count cannot be made", () => {
  // The count is an append to a log on disk: a write that fails (a lock
  // timeout, a full disk, a folder Windows holds) fails that one op, closed,
  // and the scheduler goes on with every op behind it, the owner's included.
  it("fails that op alone, and the owner's op queued behind it still launches", async () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    const notADir = join(dataDir, `not-a-dir-${k}`);
    writeFileSync(notADir, "");
    _setPeerActivityForTest({ dir: join(notADir, "activity") });
    const peers = queuedUnpumped(makeOp(stampOf(peer)));
    const owners = queuedUnpumped(makeOp(undefined));
    enqueueOp(peers.id, "interactive");
    enqueueOp(owners.id, "interactive");
    expect(() => pumpScheduler()).not.toThrow();
    expect(readOp(peers.id)?.canonical?.state).toBe("failed");
    expect(failureCode(peers)).toBe("caller_count_unavailable");
    await vi.waitFor(() => expect(backend.starts).toHaveBeenCalledTimes(1));
    expect(backend.starts.mock.calls[0][0].op.id).toBe(owners.id);
  });

  it("fails closed while nothing counts callers' runs, and leaves everyone else's alone", async () => {
    unregister();
    const { peer } = issuePeerToken("machine", "Office PC");
    const peers = submit(makeOp(stampOf(peer)));
    await vi.waitFor(() => expect(readOp(peers.id)?.canonical?.state).toBe("failed"));
    expect(failureCode(peers)).toBe("caller_admission_unregistered");
    const contacts = submit(makeOp({ who: "other", by: "a WhatsApp message from Sam" }));
    await vi.waitFor(() => expect(backend.starts).toHaveBeenCalledTimes(1));
    expect(backend.starts.mock.calls[0][0].op.id).toBe(contacts.id);
  });
});

describe("stopping a caller", () => {
  it("cancels the open runs its turns handed on, and the builds it started, and nothing of anyone else's", async () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    const { peer: kept } = issuePeerToken("local-app", "Staff Hub");
    const mine = submit(makeOp(stampOf(peer)));
    const theirs = submit(makeOp(stampOf(kept)));
    const contacts = submit(makeOp({ who: "other", by: "a WhatsApp message from Sam" }));
    const owners = submit(makeOp(undefined));
    await vi.waitFor(() => expect(backend.starts).toHaveBeenCalledTimes(4));
    keepBuildStarter(join(dataDir, "proj-peer"), "op_build_peer", stampOf(peer));
    keepBuildStarter(join(dataDir, "proj-app"), "op_build_app", stampOf(kept));
    builds.active = [{ opId: "op_build_peer" }, { opId: "op_build_app" }];

    revokePeer(peer.id);
    await vi.waitFor(() => expect(readOp(mine.id)?.canonical?.cancelRequestedAt).toBeTruthy());
    await vi.waitFor(() => expect(builds.stopRun).toHaveBeenCalledWith("op_build_peer", "cancelled"));
    for (const op of [theirs, contacts, owners]) expect(readOp(op.id)?.canonical?.cancelRequestedAt).toBeFalsy();
    expect(builds.stopRun).toHaveBeenCalledTimes(1);

    writeMcpServeConfig({ ...readMcpServeConfig(), enabled: false });
    await vi.waitFor(() => expect(readOp(theirs.id)?.canonical?.cancelRequestedAt).toBeTruthy());
    await vi.waitFor(() => expect(builds.stopRun).toHaveBeenCalledWith("op_build_app", "cancelled"));
    for (const op of [contacts, owners]) expect(readOp(op.id)?.canonical?.cancelRequestedAt).toBeFalsy();
  });

  // A background program a caller's turn started (process_start) is the
  // turn's: ended with it, found by the thread it was started from.
  it("ends the background programs started in its threads, the peers stopped by that write only", async () => {
    const { peer } = issuePeerToken("machine", "Office PC");
    const { peer: kept } = issuePeerToken("local-app", "Staff Hub");
    const program = (startedBy: string | undefined) => ({ startedBy, startedAt: Date.now() });
    const picks = (startedBy: string | undefined) => programs.kill.mock.calls.some(([match]) => (match as ProgramMatch)(program(startedBy)));

    revokePeer(peer.id);
    await vi.waitFor(() => expect(picks(peerSessionId(peer, "t-1"))).toBe(true));
    expect(picks(peerSessionId(kept, "t-1"))).toBe(false);

    writeMcpServeConfig({ ...readMcpServeConfig(), enabled: false });
    await vi.waitFor(() => expect(picks(peerSessionId(kept, "t-1"))).toBe(true));
    for (const other of ["owner-chat", "peer-", undefined]) expect(picks(other)).toBe(false);

    // A peer stopped by an earlier write is not looked for again: a program
    // in its old thread now is one the owner started there.
    programs.kill.mockClear();
    writeMcpServeConfig({ ...readMcpServeConfig(), enabled: true });
    writeMcpServeConfig({ ...readMcpServeConfig(), enabled: false });
    await vi.waitFor(() => expect(picks(peerSessionId(kept, "t-2"))).toBe(true));
    expect(picks(peerSessionId(peer, "t-2"))).toBe(false);
  });
});
