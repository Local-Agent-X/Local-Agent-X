// What the agents on this machine are doing now and what happened since a
// watcher last looked: the answer of the served tool `watch`, which only an
// app the owner approved to watch may call (watch-tool.ts).
//
// It keeps no record of runs of its own. The running list is the canonical
// loop's (listActiveCanonicalOps, those isOpUnderway says are being worked);
// what happened comes from the loop's events (run-observer.ts, a worker
// process's included) and, for a spawned agent, from the Handler, since one
// agent may run several ops and is done only once its work is merged. The feed
// adds the few things none of them says: an id that means nothing outside the
// feed, which tools a run used so far (its kind, classifyOpCategory), and the
// last WATCH_LOG_MAX happenings.
//
// A watcher looks about once a second for as long as it is open, and listing
// reads the whole operations folder on the thread the UI and voice share. So a
// look lists only when an event since the last listing can have changed what
// runs, or the last one is WATCH_RELIST_MS old; any other look reads nothing
// from the op store or the chat list.
//
// It opens at a watcher's first look, which has nothing to miss, and closes
// when no served app may watch any more (watch-switch.ts) or none has looked
// for WATCH_IDLE_MS, noticed at the next event: with nobody watching there is
// no listener, no timer and no work per event.
import { createHmac, randomBytes } from "node:crypto";
import { isOpUnderway, listActiveCanonicalOps } from "../canonical-loop/index.js";
import { readOpTurns } from "../canonical-loop/public/op-facts.js";
import { observeRunEvents } from "../canonical-loop/public/run-events.js";
import { EventBus } from "../event-bus.js";
import { warmOpIndex } from "../ops/op-index.js";
import { readOp } from "../ops/op-store.js";
import { OP_TYPE } from "../ops/op-types.js";
import type { Op } from "../ops/types.js";
import type { ServerContext } from "../server-context.js";
import type { OpCategory } from "../tool-policy/tool-policies.types.js";
import { classifyOpCategory } from "../tool-tracker.js";
import { WatchLog } from "./watch-log.js";
import { agentStatusOf, chatsOf, runName, type NamedRun } from "./watch-names.js";
import { watchFeedOpened } from "./watch-switch.js";

type CanonicalEvent = Parameters<NonNullable<Parameters<typeof observeRunEvents>[0]>>[0];
type Sessions = Pick<ServerContext, "sessionStore">;

/** How long the feed stays open with nobody looking. A watcher back later starts from the running list. */
export const WATCH_IDLE_MS = 10 * 60_000;

/**
 * The oldest a listing gets while somebody looks. The events say when a run
 * starts or ends, so this is only for what they cannot say: a chat renamed, a
 * run that became another caller's, a worker process's event that never came.
 * Ten seconds is soon enough to read a new name, and a tenth of the reads.
 */
export const WATCH_RELIST_MS = 10_000;

export type WatchEventType = "started" | "finished" | "failed" | "trouble";
/** `blocked`: a gate blocked or withheld a step. `refused`: the owner declined one. */
export type WatchTrouble = "blocked" | "refused";

export interface WatchAnswer {
  cursor: string;
  running: Array<{ id: string; kind: OpCategory; name: string; startedAt: string }>;
  events: Array<{ at: string; id: string; type: WatchEventType; kind: OpCategory; name: string; trouble?: WatchTrouble }>;
}

/** One run: an op, or a spawned agent with every op it runs. */
interface Run extends NamedRun {
  key: string;
  startedAt: string;
  tools: Set<string>;
  /** Whether its start is in the log, or was before the feed opened. */
  told: boolean;
  /** Whether it was under way at any time since the feed opened: one that never was ends unsaid. */
  seen: boolean;
  /** Its name as last worked out; absent, it is worked out when next said. */
  name?: string;
  /** When a listing first missed it, while no event has said it ended. */
  missingSince?: number;
}

interface Happening { at: string; run: Run; type: WatchEventType; trouble?: WatchTrouble }

/** An op that is itself one tool's run counts as having used it, before its own tools say more. */
const TOOL_OF_TYPE: Record<string, string> = { [OP_TYPE.appBuild]: "build_app", [OP_TYPE.appBuilder]: "build_app", [OP_TYPE.selfEdit]: "self_edit" };

/** Ended runs remembered, so a late or repeated event never brings one back. */
const ENDED_MAX = 2_000;

/** Ids are this process's word for a run: keyed, so no caller can make or read one. */
const ID_KEY = randomBytes(32);
const watchId = (key: string): string => createHmac("sha256", ID_KEY).update(key).digest("base64url").slice(0, 22);

function agentIdOf(op: Op): string | undefined {
  if (op.type !== OP_TYPE.agentSpawn) return undefined;
  const d = op.runtimeDescriptor;
  return d?.kind === "delegated-op" && d.adapter === "provider-exact" ? d.surface?.runId : undefined;
}

const agentKey = (agentId: string): string => `agent:${agentId}`;
const keyOf = (op: Op): string => { const agent = agentIdOf(op); return agent ? agentKey(agent) : `op:${op.id}`; };

/** Whether the agent is still at work by the Handler's word, between two of its ops or merging included. */
function agentAtWork(agentId: string | undefined): boolean {
  const status = agentId ? agentStatusOf(agentId)?.status : undefined;
  return status !== undefined && status !== "succeeded" && status !== "failed";
}

class WatchFeed {
  private readonly log = new WatchLog<Happening>();
  private readonly runs = new Map<string, Run>();
  private readonly keyByOp = new Map<string, string>();
  private readonly ended = new Set<string>();
  /** The last trouble told, per op, so an event relayed twice is told once. */
  private readonly troubleSeq = new Map<string, number>();
  private lastLook = Date.now();
  /** What runs, as last listed, when that was, and whether an event may have changed it since. */
  private listed: Run[] = [];
  private listedAt = 0;
  private stale = false;
  private readonly onEvent = (event: CanonicalEvent): void => this.take(event);
  private readonly onAgentResult = (r: { agentId: string; success?: boolean; opId?: string }): void => {
    // Stopped by someone is an end, not a failure; the Handler says both alike.
    const failed = r.success === false && !(r.opId && readOp(r.opId)?.canonical?.state === "cancelled");
    this.end(agentKey(r.agentId), new Date().toISOString(), failed);
  };

  constructor() {
    observeRunEvents(this.onEvent);
    EventBus.on("handler:agent-result", this.onAgentResult);
    this.list(true);
  }

  close(): void {
    observeRunEvents(null);
    EventBus.off("handler:agent-result", this.onAgentResult);
  }

  look(ctx: Sessions, cursor: string | undefined): WatchAnswer {
    this.lastLook = Date.now();
    // A clock set back counts as old too, or the list would stand still until it caught up.
    if (this.stale || Math.abs(this.lastLook - this.listedAt) >= WATCH_RELIST_MS) this.list(false);
    const chats = chatsOf(ctx);
    const { cursor: next, entries } = this.log.after(cursor);
    const say = (run: Run) => ({ id: watchId(run.key), kind: classifyOpCategory(run.tools), name: run.name ??= runName(chats, run) });
    return {
      cursor: next,
      running: this.listed.map((run) => ({ ...say(run), startedAt: run.startedAt })),
      events: entries.map((e) => ({ at: e.at, type: e.type, ...say(e.run), ...(e.trouble ? { trouble: e.trouble } : {}) })),
    };
  }

  /**
   * Reads what runs from the loop: the ops that have begun and are under way,
   * and the agents at work between two ops. A run that has begun but is not
   * under way (paused, or left by a process that died) is held, not listed: it
   * keeps its id for when it goes on, which is no start. `told`: these runs'
   * starts are no news.
   */
  private list(told: boolean): void {
    this.stale = false;
    this.listedAt = Date.now();
    const live = new Set<Run>();
    const held = new Set<Run>();
    for (const open of listActiveCanonicalOps()) {
      const { opId, startedAt } = open;
      if (startedAt === null) continue;
      const underway = isOpUnderway(open);
      const known = this.runs.get(this.keyByOp.get(opId) ?? "");
      const op = known ? null : readOp(opId);
      const run = known ?? (op && this.adopt(op, told || !underway));
      if (run) (underway ? live : held).add(run);
    }
    for (const run of this.runs.values()) {
      if (live.has(run)) continue;
      // Before the Handler's word: to it, an agent whose op is paused is still at work.
      if (held.has(run)) run.missingSince = undefined;
      else if (agentAtWork(run.agentId)) live.add(run);
      else this.missed(run);
    }
    for (const run of live) {
      run.seen = true;
      run.name = undefined;
      run.missingSince = undefined;
    }
    this.listed = [...live].sort((x, y) => x.startedAt.localeCompare(y.startedAt));
  }

  /**
   * A run no longer under way whose end no event has told. A worker process's
   * end is on disk a moment before its event is relayed, so it gets one more
   * interval; after that the event is lost and the run is let go, untold: how
   * it ended was not heard, and it has left the running list.
   */
  private missed(run: Run): void {
    run.missingSince ??= this.listedAt;
    if (this.listedAt - run.missingSince < WATCH_RELIST_MS) return;
    this.forget(run);
    for (const [opId, key] of this.keyByOp) {
      if (key !== run.key) continue;
      this.keyByOp.delete(opId);
      this.troubleSeq.delete(opId);
    }
  }

  /** The run `op` belongs to, known from now on; null when it has ended. */
  private adopt(op: Op, told: boolean): Run | null {
    const key = keyOf(op);
    if (this.ended.has(key)) return null;
    this.keyByOp.set(op.id, key);
    const known = this.runs.get(key);
    if (known) {
      known.opId = op.id;
      return known;
    }
    const agentId = agentIdOf(op);
    const own = TOOL_OF_TYPE[op.type];
    const used = readOpTurns(op.id).flatMap((t) => t.toolCallSummary.map((c) => c.tool));
    const run: Run = {
      key, opId: op.id, type: op.type, sessionId: op.canonical?.sessionId ?? undefined, agentId, told, seen: false,
      startedAt: op.startedAt ?? new Date().toISOString(), tools: new Set(own ? [own, ...used] : used),
    };
    this.runs.set(key, run);
    return run;
  }

  private take(event: CanonicalEvent): void {
    if (Date.now() - this.lastLook > WATCH_IDLE_MS) return closeFeed();
    const body = event.body ?? {};
    if (event.type === "state_changed") return this.stateChanged(event, body.to);
    if (event.type !== "tool_started" && event.type !== "tool_finished") return;
    const run = this.runs.get(this.keyByOp.get(event.opId) ?? "");
    if (!run) return;
    if (typeof body.tool === "string") run.tools.add(body.tool);
    if (event.type === "tool_finished") this.trouble(run, event, body);
  }

  private stateChanged(event: CanonicalEvent, to: unknown): void {
    if (to === "running") {
      this.stale = true;
      const op = readOp(event.opId);
      const run = op && this.adopt(op, false);
      if (!run) return;
      run.seen = true;
      if (run.told) return;
      run.told = true;
      this.log.add({ at: event.ts, run, type: "started" });
      return;
    }
    // It left the running list, or may have. Nothing is told: it has not ended,
    // and no event says paused. A new op's first `queued` changes nothing.
    if (to === "paused" || (to === "queued" && event.body?.from)) this.stale = true;
    if (to !== "succeeded" && to !== "failed" && to !== "cancelled") return;
    this.stale = true;
    const key = this.keyByOp.get(event.opId);
    this.keyByOp.delete(event.opId);
    this.troubleSeq.delete(event.opId);
    // An op that never ran was never told of. An agent still at work has
    // another op to run, or its work to merge: its own result ends it.
    if (!key || agentAtWork(this.runs.get(key)?.agentId)) return;
    this.end(key, event.ts, to === "failed");
  }

  private trouble(run: Run, event: CanonicalEvent, body: Record<string, unknown>): void {
    // A block record with this layer is the notice of an earlier block shown again (tool-message-carry.ts).
    const block = body.block as { layer?: unknown } | undefined;
    const trouble = body.status === "declined" ? "refused" : block && block.layer !== "quarantine-notice" ? "blocked" : null;
    if (!trouble || event.seq <= (this.troubleSeq.get(event.opId) ?? -1)) return;
    this.troubleSeq.set(event.opId, event.seq);
    this.log.add({ at: event.ts, run, type: "trouble", trouble });
  }

  private end(key: string, at: string, failed: boolean): void {
    const run = this.runs.get(key);
    if (!run) return;
    this.forget(run);
    if (!run.seen) return;
    this.stale = true;
    // Its name is worked out once more: whose run it is may have changed since the last listing.
    run.name = undefined;
    this.log.add({ at, run, type: failed ? "failed" : "finished" });
  }

  private forget(run: Run): void {
    this.runs.delete(run.key);
    this.ended.add(run.key);
    if (this.ended.size > ENDED_MAX) this.ended.delete(this.ended.values().next().value as string);
  }
}

let feed: WatchFeed | null = null;

function closeFeed(): void {
  feed?.close();
  feed = null;
  watchFeedOpened(null);
}

/**
 * What is running, and what happened after `cursor`. `allowed` is asked right
 * before the feed opens, with nothing awaited in between, so an app revoked
 * while the op index warmed opens nothing; null then.
 */
export async function watchRuns(ctx: Sessions, cursor: string | undefined, allowed: () => boolean): Promise<WatchAnswer | null> {
  // The first listing of a cold index reads every op on disk in one go on this thread (ops/op-index.ts).
  await warmOpIndex();
  if (!allowed()) return null;
  if (!feed) {
    feed = new WatchFeed();
    watchFeedOpened(closeFeed);
  }
  return feed.look(ctx, cursor);
}

/** Whether the feed is listening now. */
export function watchFeedIsOpen(): boolean {
  return feed !== null;
}
