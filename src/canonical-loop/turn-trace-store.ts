/**
 * Per-turn trace artifact: `op-turns/<idx>.trace.json.gz`, beside the turn
 * record the commit path publishes.
 *
 * The turn record holds the parsed calls, result hashes and timings; nothing
 * held the prompt the model was actually sent, the raw answer before
 * extraction, or its thinking, so a run could not be replayed as the model
 * saw it (Phase 0 audit, section 10). This artifact is that record. It is
 * evidence, not state: nothing in the loop reads it back, it is written after
 * the turn's durable commit, and a failure here is logged and dropped rather
 * than failing the turn. Stamped with a run id so an eval can group the ops
 * of one run: `LAX_RUN_ID` when a rig sets it, else one id per process boot.
 *
 * `LAX_TRACE_TURNS=0` turns the artifact off.
 *
 * Each step re-sends the whole history, so a trace keeps only the rows that
 * changed: when the previous trace this process wrote for the op shares a
 * prefix of rows with this one, those rows are named (`messagesFrom`) instead
 * of stored again. A 72-step Opus run sent 8.2M prompt tokens in all; stored
 * whole that is megabytes per run, stored this way about what one step holds.
 * readTurnTrace puts the history back together; `scripts/lax-trace.mjs`
 * (readTraceFile) does the same for the scripts that read traces directly.
 *
 * The system prompt and the tool list are the same on nearly every step of a
 * run and are two thirds of what a step's trace holds once the history is
 * stored this way (measured over 8,700 traces, 2026-12-30). They are stored on
 * the step that first sent them and named after that (`systemPromptFrom`,
 * `toolsFrom`: the turn whose trace holds them whole), and stored again
 * whenever either changes, so every step still reads back exactly what it
 * sent. Both readers put them back.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { opTurnsDir, opTurnTracePath } from "./schema.js";
import type { TurnTrace } from "./adapter-contract.js";
import { resolveModelProfile } from "../local-runtimes/model-profile.js";
import { createLogger } from "../logger.js";

const logger = createLogger("canonical-loop.turn-trace");

/** Where a stored trace's history starts: its first `count` rows are the
 *  first `count` rows of turn `turnIdx`'s trace, and `messages` holds the rest. */
export interface MessagesFrom { turnIdx: number; count: number }

export interface StoredTurnTrace extends TurnTrace {
  /** 2: `request.messages` may be the rows after `request.messagesFrom`.
   *  3: `request.systemPrompt` and `request.tools` may also be empty and named
   *  by `systemPromptFrom` / `toolsFrom`. A reader of 3 reads 2 unchanged. */
  schemaVersion: 2 | 3;
  request: TurnTrace["request"] & {
    messagesFrom?: MessagesFrom;
    /** The turn whose trace holds this step's system prompt; `systemPrompt` is "" here. */
    systemPromptFrom?: number;
    /** The turn whose trace holds this step's tool list; `tools` is [] here. */
    toolsFrom?: number;
  };
  runId: string;
  opId: string;
  turnIdx: number;
  /** The declared profile the model ran under (config/model-profiles), or
   *  null when it has none — so an experiment's traces name their profile. */
  profileId: string | null;
  profileHash: string | null;
}

const bootRunId = `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

/** The run every trace written by this process belongs to. */
export function resolveRunId(): string {
  return process.env.LAX_RUN_ID?.trim() || bootRunId;
}

export function turnTracingEnabled(): boolean {
  return process.env.LAX_TRACE_TURNS !== "0";
}

/** A part of the request stored whole on one step: which turn's trace holds
 *  it, and its text (the prompt itself, or the tool list as JSON). */
interface Held { turnIdx: number; text: string }

/** What the last trace this process wrote per op holds: its history rows, one
 *  JSON string each, and where the prompt and the tool list it sent are
 *  stored whole. Only a trace that reached disk is remembered, so a stored
 *  `messagesFrom`, `systemPromptFrom` or `toolsFrom` always names a trace that
 *  exists. */
interface Written { turnIdx: number; rows: string[]; prompt: Held; tools: Held }
const lastWritten = new Map<string, Written>();
const MAX_REMEMBERED_OPS = 16;

function remember(opId: string, written: Written): void {
  lastWritten.delete(opId);
  lastWritten.set(opId, written);
  if (lastWritten.size > MAX_REMEMBERED_OPS) lastWritten.delete(lastWritten.keys().next().value as string);
}

function sharedRows(a: string[], b: string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return k;
}

/** Where `text` is stored whole: the earlier trace that already holds the
 *  same text, else this turn's own. An empty part is never named: there is
 *  nothing to save, and a reader could not tell it from a missing one. */
function heldBy(earlier: Held | undefined, turnIdx: number, text: string, empty: string): Held {
  return earlier && text !== empty && earlier.text === text ? earlier : { turnIdx, text };
}

/** The request as this step's trace stores it: the history rows it shares
 *  with the trace before it, and a prompt or tool list an earlier trace holds,
 *  are named instead of stored again. */
function storedRequest(trace: TurnTrace, turnIdx: number, prev: Written | undefined): { request: StoredTurnTrace["request"]; written: Written } {
  const earlier = prev && prev.turnIdx < turnIdx ? prev : undefined;
  const rows = trace.request.messages.map((m) => JSON.stringify(m));
  const shared = earlier ? sharedRows(earlier.rows, rows) : 0;
  const prompt = heldBy(earlier?.prompt, turnIdx, trace.request.systemPrompt, "");
  const tools = heldBy(earlier?.tools, turnIdx, JSON.stringify(trace.request.tools), "[]");
  const request: StoredTurnTrace["request"] = {
    ...trace.request,
    ...(earlier && shared > 0 ? { messages: trace.request.messages.slice(shared), messagesFrom: { turnIdx: earlier.turnIdx, count: shared } } : {}),
    ...(prompt.turnIdx !== turnIdx ? { systemPrompt: "", systemPromptFrom: prompt.turnIdx } : {}),
    ...(tools.turnIdx !== turnIdx ? { tools: [], toolsFrom: tools.turnIdx } : {}),
  };
  return { request, written: { turnIdx, rows, prompt, tools } };
}

/** Write the artifact once; a second publish for the same turn is a no-op.
 *  Never throws: the turn is already committed when this runs. */
export function publishTurnTrace(opId: string, turnIdx: number, trace: TurnTrace): boolean {
  if (!turnTracingEnabled()) return false;
  try {
    const target = opTurnTracePath(opId, turnIdx);
    if (existsSync(target)) return false;
    const dir = opTurnsDir(opId);
    mkdirSync(dir, { recursive: true });
    const profile = profileFor(trace.model);
    const { request, written } = storedRequest(trace, turnIdx, lastWritten.get(opId));
    const stored: StoredTurnTrace = {
      schemaVersion: 3, runId: resolveRunId(), opId, turnIdx,
      profileId: profile?.profileId ?? null, profileHash: profile?.profileHash ?? null,
      ...trace,
      request,
    };
    const tmp = `${target}.${process.pid}-${randomUUID()}.stage`;
    writeFileSync(tmp, gzipSync(Buffer.from(JSON.stringify(stored))), { mode: 0o600 });
    renameSync(tmp, target);
    remember(opId, written);
    return true;
  } catch (e) {
    logger.warn(`trace for ${opId}#${turnIdx} not written: ${(e as Error).message}`);
    return false;
  }
}

function profileFor(model: string): { profileId: string; profileHash: string } | null {
  try {
    return resolveModelProfile(model);
  } catch {
    return null;
  }
}

/** A turn's trace as the step sent it: the rows named by `messagesFrom`, and
 *  a prompt or tool list named by `systemPromptFrom` / `toolsFrom`, are read
 *  back from the traces that hold them. When such a trace is gone the stored
 *  part is returned as it is with its name still set, so a reader can tell
 *  which part is missing. */
export function readTurnTrace(opId: string, turnIdx: number): StoredTurnTrace | null {
  const stored = readStoredTrace(opId, turnIdx);
  return stored ? withHeldParts(opId, turnIdx, withHistory(opId, turnIdx, stored)) : null;
}

function withHistory(opId: string, turnIdx: number, stored: StoredTurnTrace): StoredTurnTrace {
  const from = stored.request.messagesFrom;
  if (!from || from.turnIdx >= turnIdx) return stored;
  const baseStored = readStoredTrace(opId, from.turnIdx);
  const base = baseStored && withHistory(opId, from.turnIdx, baseStored);
  if (!base || base.request.messagesFrom || base.request.messages.length < from.count) return stored;
  const request = { ...stored.request, messages: [...base.request.messages.slice(0, from.count), ...stored.request.messages] };
  delete request.messagesFrom;
  return { ...stored, request };
}

/** The prompt and the tool list put back from the traces that hold them
 *  whole. A holder never names another, so each is one read. */
function withHeldParts(opId: string, turnIdx: number, trace: StoredTurnTrace): StoredTurnTrace {
  const request = { ...trace.request };
  const holder = (at: number | undefined): StoredTurnTrace["request"] | null =>
    at === undefined || at >= turnIdx ? null : readStoredTrace(opId, at)?.request ?? null;
  const prompt = holder(request.systemPromptFrom);
  if (prompt && prompt.systemPromptFrom === undefined) {
    request.systemPrompt = prompt.systemPrompt;
    delete request.systemPromptFrom;
  }
  const tools = holder(request.toolsFrom);
  if (tools && tools.toolsFrom === undefined) {
    request.tools = tools.tools;
    delete request.toolsFrom;
  }
  return { ...trace, request };
}

function readStoredTrace(opId: string, turnIdx: number): StoredTurnTrace | null {
  const path = opTurnTracePath(opId, turnIdx);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as StoredTurnTrace;
  } catch {
    return null;
  }
}
