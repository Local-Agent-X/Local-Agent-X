// The watch feed over the loop's real op store and event seam: what runs, what
// happened since a cursor, ids that say nothing, a worker process's repeats
// told once, an agent told of once whatever ops it runs, and nothing listening
// once nobody may watch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The reads a look may cost, counted where they are made: the ops listed, op records read, the chat list. */
const reads = vi.hoisted(() => ({ listings: 0, ops: 0, chats: 0 }));
vi.mock("../canonical-loop/index.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../canonical-loop/index.js")>();
  return { ...real, listActiveCanonicalOps: () => { reads.listings++; return real.listActiveCanonicalOps(); } };
});
vi.mock("../ops/op-store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ops/op-store.js")>();
  return { ...real, readOp: (id: string) => { reads.ops++; return real.readOp(id); } };
});

import { enqueueOp, getLeaseConfig, resetScheduler } from "../canonical-loop/index.js";
import { Handler } from "../agency/handler.js";
import { EventBus } from "../event-bus.js";
import { writeOp } from "../ops/op-store.js";
import { OP_TYPE } from "../ops/op-types.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { issuePeerToken, revokePeer } from "./peer-auth.js";
import { WATCH_IDLE_MS, WATCH_RELIST_MS, watchFeedIsOpen, watchRuns, type WatchAnswer } from "./watch-feed.js";
import { closeWatchFeed } from "./watch-switch.js";
import { agentRuntime, emitOpEvent, moveOp, putOp } from "./watch-op.test-helper.js";

let chats: Array<{ id: string; title: string; messages: unknown[] }> = [];
const ctx = { sessionStore: { list: () => { reads.chats++; return chats; }, load: (id: string) => chats.find((c) => c.id === id) ?? null } } as never;
const look = async (cursor?: string): Promise<WatchAnswer> => (await watchRuns(ctx, cursor, () => true))!;
const told = (a: WatchAnswer) => a.events.map((e) => (e.trouble ? `${e.type}:${e.trouble}` : e.type));
const finished = (opId: string, body: Record<string, unknown>) => emitOpEvent(opId, "tool_finished", { turnIdx: 0, durationMs: 1, ...body });

let open: Array<ReturnType<typeof putOp>>;
const running = (type: string, over = {}) => { const op = putOp(type, over); open.push(op); return op; };
/** An op that starts now: queued on disk, then moved to running. */
const starting = (type: string, over = {}) => { const op = putOp(type, over, "queued"); open.push(op); moveOp(op, "running"); return op; };

beforeEach(() => { open = []; chats = []; });
afterEach(() => {
  vi.useRealTimers();
  closeWatchFeed();
  resetScheduler();
  for (const op of open) if (["running", "queued", "paused", "cancelling"].includes(op.canonical!.state!)) moveOp(op, "cancelled");
});

describe("watch", () => {
  it("first gives what runs, with no events, then what happened after its cursor", async () => {
    const before = running(OP_TYPE.mailWatch);
    const first = await look();
    expect(first.events).toEqual([]);
    expect(first.running).toEqual([{ id: expect.any(String), kind: "general", name: "Checking mail", startedAt: before.startedAt }]);

    const op = starting(OP_TYPE.travelWatch);
    const second = await look(first.cursor);
    expect(second.running).toHaveLength(2);
    expect(second.events).toEqual([{ at: expect.stringMatching(/^\d{4}-.*Z$/), id: expect.any(String), type: "started", kind: "general", name: "Watching travel" }]);
    expect(second.running.map((r) => r.id)).toContain(second.events[0].id);

    moveOp(op, "succeeded");
    moveOp(before, "failed");
    const third = await look(second.cursor);
    expect(told(third)).toEqual(["finished", "failed"]);
    expect(third.events[0].id).toBe(second.events[0].id);
    expect(third.running).toEqual([]);
    expect((await look("made-up.3")).events).toEqual([]);
  });

  it("ids say nothing of the op, and stay a run's own across a close", async () => {
    const op = running(OP_TYPE.mailWatch);
    const [a] = (await look()).running;
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(op.id).not.toContain(a.id);
    closeWatchFeed();
    const cursor = (await look()).cursor;
    closeWatchFeed();
    const again = await look(cursor);
    expect(again.running[0].id).toBe(a.id);
    expect(again.events).toEqual([]);
  });

  it("the kind is what the run's tools say, as it goes; a build is coding from the start", async () => {
    const op = running(OP_TYPE.freeform);
    running(OP_TYPE.appBuild);
    const kinds = async () => Object.fromEntries((await look()).running.map((r) => [r.name, r.kind]));
    expect(await kinds()).toEqual({ "Working on a chat's request": "general", "Building an app": "coding" });
    emitOpEvent(op.id, "tool_started", { turnIdx: 0, tool: "web_search" });
    expect((await kinds())["Working on a chat's request"]).toBe("research");
  });

  it("a blocked step and a declined one are trouble, told once and without the step, its arguments or the reason", async () => {
    const op = running(OP_TYPE.mailWatch);
    const { cursor } = await look();
    const blocked = finished(op.id, { tool: "http_request", status: "blocked", block: { layer: "arikernel", reason: "SECRET REASON", notice: "none" } });
    const { recordRunEvent } = await import("../canonical-loop/public/test-surface.js");
    recordRunEvent(blocked);
    finished(op.id, { tool: "bash", status: "declined" });
    finished(op.id, { tool: "show_unblock_control", status: "ok", block: { layer: "quarantine-notice", reason: "x", notice: "none" } });
    finished(op.id, { tool: "bash", status: "error" });
    const seen = await look(cursor);
    expect(told(seen)).toEqual(["trouble:blocked", "trouble:refused"]);
    expect(JSON.stringify(seen)).not.toMatch(/SECRET REASON|http_request|bash|RAW TASK/);
  });

  it("lists only what is being worked: not an op yet to begin, a paused one, one queued with nobody to run it, or one a dead process left", async () => {
    const put = (state: Parameters<typeof putOp>[2], over = {}) => { const op = putOp(OP_TYPE.travelWatch, over, state); open.push(op); return op; };
    const unbegun = put("queued", { startedAt: undefined });
    const paused = put("paused");
    const parked = put("queued");
    // Its last renewal was before this process started, so whoever wrote it is gone.
    const beforeStart = Date.now() - process.uptime() * 1000 - 1_000;
    const orphan = put("running", { canonical: { state: "running", flagValue: true, leaseOwner: "w-dead", leaseExpiresAt: new Date(beforeStart + getLeaseConfig().leaseDurationMs).toISOString() } });
    const retrying = put("queued", { type: OP_TYPE.mailWatch, canonical: { state: "queued", flagValue: true, retryNotBefore: new Date(Date.now() + 60_000).toISOString() } });
    enqueueOp(retrying.id, "interactive");
    const cancelling = put("cancelling", { type: OP_TYPE.skillReview });
    const first = await look();
    expect(first.running.map((r) => r.name).sort()).toEqual(["Checking mail", "Reviewing a skill"]);
    expect(first.events).toEqual([]);
    // Never shown, so their ends are no news either.
    for (const op of [unbegun, paused, parked]) moveOp(op, "cancelled");
    moveOp(orphan, "failed");
    expect((await look(first.cursor)).events).toEqual([]);
    moveOp(cancelling, "cancelled");
    expect(told(await look(first.cursor))).toEqual(["finished"]);
  });

  it("a run paused before the feed opened comes back when resumed, which is no start, and its end is told", async () => {
    const op = putOp(OP_TYPE.mailWatch, {}, "paused");
    open.push(op);
    const { cursor, running: none } = await look();
    expect(none).toEqual([]);
    moveOp(op, "queued");
    moveOp(op, "running");
    const back = await look(cursor);
    expect(back.running).toEqual([{ id: expect.any(String), kind: "general", name: "Checking mail", startedAt: op.startedAt }]);
    expect(back.events).toEqual([]);
    moveOp(op, "succeeded");
    expect((await look(cursor)).events).toEqual([expect.objectContaining({ type: "finished", id: back.running[0].id })]);
  });

  it("a run stopped by someone finished; a repeated end is told once", async () => {
    const { cursor } = await look();
    const op = starting(OP_TYPE.mailWatch);
    moveOp(op, "cancelled");
    emitOpEvent(op.id, "state_changed", { from: "running", to: "cancelled", reason: "relayed again" });
    emitOpEvent(op.id, "state_changed", { from: "queued", to: "running", reason: "relayed late" });
    expect(told(await look(cursor))).toEqual(["started", "finished"]);
  });
});

describe("a spawned agent", () => {
  const spawn = () => Handler.getInstance().attachExternalRun({ name: "Checkout", role: "builder", task: "RAW TASK TEXT" }).agentId;

  it("is one run over the ops it runs, and ends when the agent does", async () => {
    const { cursor } = await look();
    const agentId = spawn();
    const one = starting(OP_TYPE.agentSpawn, agentRuntime(agentId));
    moveOp(one, "succeeded");
    // Its work merges, or it is sent back: still the same run.
    const between = await look(cursor);
    expect(told(between)).toEqual(["started"]);
    expect(between.running.map((r) => r.name)).toEqual(["Checkout (Builder)"]);
    const two = starting(OP_TYPE.agentSpawn, agentRuntime(agentId));
    moveOp(two, "succeeded");
    Handler.getInstance().finalizeExternalRun(agentId, { result: "done", success: true });
    void EventBus.emit("handler:agent-result", { agentId, result: "done", success: true });
    const after = await look(cursor);
    expect(told(after)).toEqual(["started", "finished"]);
    expect(new Set(after.events.map((e) => e.id)).size).toBe(1);
    expect(after.running).toEqual([]);
    expect(JSON.stringify(after)).not.toContain(agentId);
  });

  it("paused leaves the list though its Handler has it at work, and comes back the same run", async () => {
    const { cursor } = await look();
    const agentId = spawn();
    const op = starting(OP_TYPE.agentSpawn, agentRuntime(agentId));
    const [before] = (await look()).running;
    moveOp(op, "paused");
    expect(Handler.getInstance().getAgentStatus(agentId)).not.toMatchObject({ status: "succeeded" });
    expect((await look()).running).toEqual([]);
    moveOp(op, "queued");
    moveOp(op, "running");
    const back = await look(cursor);
    expect(back.running).toEqual([before]);
    expect(told(back)).toEqual(["started"]);
    Handler.getInstance().finalizeExternalRun(agentId, { result: "done", success: true });
    moveOp(op, "succeeded");
  });

  it("that failed failed, one stopped finished", async () => {
    const { cursor } = await look();
    for (const state of ["failed", "cancelled"] as const) {
      const agentId = spawn();
      const op = starting(OP_TYPE.agentSpawn, agentRuntime(agentId));
      moveOp(op, state);
      Handler.getInstance().finalizeExternalRun(agentId, { result: "no", success: false });
      void EventBus.emit("handler:agent-result", { agentId, result: "no", success: false, opId: op.id });
    }
    expect(told(await look(cursor))).toEqual(["started", "failed", "started", "finished"]);
  });
});

describe("what a look costs", () => {
  const later = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
  const spent = async (during: () => Promise<unknown>) => {
    Object.assign(reads, { listings: 0, ops: 0, chats: 0 });
    await during();
    return { ...reads };
  };
  const NOTHING = { listings: 0, ops: 0, chats: 0 };
  const chatTurn = (id: string) => { const op = putOp(OP_TYPE.chatTurn, {}, "running", id); open.push(op); return op; };

  it("nothing, look after look, while no run starts or ends; its steps are still told, and its kind", async () => {
    chats = [{ id: "c1", title: "Rent plan", messages: [{ role: "user", content: "hi" }] }];
    const turn = chatTurn("c1");
    running(OP_TYPE.mailWatch);
    const { cursor, running: first } = await look();
    expect(await spent(async () => { for (let i = 0; i < 20; i++) expect((await look(cursor)).running).toEqual(first); })).toEqual(NOTHING);
    expect(await spent(async () => {
      emitOpEvent(turn.id, "tool_started", { turnIdx: 0, tool: "web_search" });
      finished(turn.id, { tool: "web_search", status: "declined" });
      const seen = await look(cursor);
      expect(told(seen)).toEqual(["trouble:refused"]);
      expect(seen.running.find((r) => r.name === "Rent plan")!.kind).toBe("research");
    })).toEqual(NOTHING);
  });

  it("one listing when it opens, one after a run starts or ends, however many did, and an ended run's name once", async () => {
    expect((await spent(() => look())).listings).toBe(1);
    const cursor = (await look()).cursor;
    const [a, b] = [starting(OP_TYPE.mailWatch), starting(OP_TYPE.travelWatch)];
    expect((await spent(() => look())).listings).toBe(1);
    moveOp(a, "succeeded");
    expect((await spent(async () => { expect((await look()).running.map((r) => r.name)).toEqual(["Watching travel"]); })).listings).toBe(1);
    moveOp(b, "failed");
    await look(cursor);
    expect(await spent(async () => { expect(told(await look(cursor))).toEqual(["started", "started", "finished", "failed"]); })).toEqual(NOTHING);
  });

  it("one listing once the last is old, with the chat list read once for every chat, and new names then", async () => {
    chats = ["c1", "c2"].map((id) => ({ id, title: `Plan ${id}`, messages: [{ role: "user", content: "hi" }] }));
    chatTurn("c1");
    chatTurn("c2");
    await look();
    chats[0].title = "Renamed";
    later(WATCH_RELIST_MS - 1_000);
    expect(await spent(async () => { expect((await look()).running.map((r) => r.name).sort()).toEqual(["Plan c1", "Plan c2"]); })).toEqual(NOTHING);
    later(WATCH_RELIST_MS);
    const cost = await spent(async () => { expect((await look()).running.map((r) => r.name).sort()).toEqual(["Plan c2", "Renamed"]); });
    expect(cost).toMatchObject({ listings: 1, chats: 1 });
    expect(await spent(() => look())).toEqual(NOTHING);
  });

  it("a run that pauses leaves at the next look, told of by no event, and is the same run when it resumes, however long after", async () => {
    const op = running(OP_TYPE.mailWatch);
    const { cursor, running: [before] } = await look();
    moveOp(op, "paused");
    const paused = await look(cursor);
    expect(paused).toMatchObject({ running: [], events: [] });
    expect(await spent(() => look(cursor))).toEqual(NOTHING);
    // Past the point where a run whose end was lost is let go.
    for (const ms of [WATCH_RELIST_MS, WATCH_RELIST_MS, WATCH_RELIST_MS]) { later(ms); expect((await look(cursor)).running).toEqual([]); }
    moveOp(op, "queued");
    moveOp(op, "running");
    const back = await look(cursor);
    expect(back).toMatchObject({ running: [before], events: [] });
    moveOp(op, "paused");
    moveOp(op, "cancelled");
    expect(told(await look(cursor))).toEqual(["finished"]);
  });

  it("a run whose end was never relayed leaves the list at the next listing, and is let go untold an interval later", async () => {
    const lost = running(OP_TYPE.mailWatch);
    const late = running(OP_TYPE.travelWatch);
    const { cursor } = await look();
    const endOnDisk = (op: typeof lost) => writeOp({ ...op, status: "completed", canonical: { ...op.canonical!, state: "succeeded" } });
    endOnDisk(lost);
    endOnDisk(late);
    later(WATCH_RELIST_MS);
    expect((await look(cursor)).running).toEqual([]);
    // Relayed a moment after the record: still told.
    moveOp(late, "succeeded");
    later(WATCH_RELIST_MS);
    expect(told(await look(cursor))).toEqual(["finished"]);
    moveOp(lost, "succeeded");
    const after = await look(cursor);
    expect(told(after)).toEqual(["finished"]);
    expect(after.running).toEqual([]);
  });
});

describe("the feed costs nothing while nobody may watch", () => {
  let dir: string;
  const serving = (enabled: boolean) => writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled }, dir);
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-watch-feed-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("is closed until the first look, closes on the write that leaves no watching app served, and stays open for another", async () => {
    serving(true);
    const a = issuePeerToken("local-app", "Agent City", dir, "watch").peer;
    const b = issuePeerToken("local-app", "Wall screen", dir, "watch").peer;
    issuePeerToken("local-app", "Hub", dir);
    expect(watchFeedIsOpen()).toBe(false);
    await look();
    expect(watchFeedIsOpen()).toBe(true);
    revokePeer(a.id, dir);
    expect(watchFeedIsOpen()).toBe(true);
    revokePeer(b.id, dir);
    expect(watchFeedIsOpen()).toBe(false);

    issuePeerToken("local-app", "Agent City", dir, "watch");
    await look();
    serving(false);
    expect(watchFeedIsOpen()).toBe(false);
  });

  it("closes at the first event after nobody looked for a while, and an app no longer allowed opens nothing", async () => {
    await look();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + WATCH_IDLE_MS + 1 });
    emitOpEvent("op_any", "tool_started", { turnIdx: 0, tool: "read" });
    expect(watchFeedIsOpen()).toBe(false);
    expect(await watchRuns(ctx, undefined, () => false)).toBeNull();
    expect(watchFeedIsOpen()).toBe(false);
  });
});
