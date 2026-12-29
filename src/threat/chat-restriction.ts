/**
 * A chat's leak restriction, kept with the chat.
 *
 * The engine that begins one lives for a single message, and a caught marker
 * was remembered in memory only, so the next message, a call run from the
 * inbox, a voice turn or an app restart began with nothing on record. Each
 * restricted chat has one small file here, read on every check, so whichever
 * engine or process judges the chat's next call judges it by the same record.
 *
 * What is kept is the score the restriction rests on and what it names. Never
 * a marker itself: the record says one was caught, not which.
 *
 * Absence is not an end. A record that is over says so (`ended`), because an
 * engine restored in another process or container may hold a restriction this
 * folder has never seen, and must keep it. A file that cannot be read is a
 * restriction only the owner ends: what it held is unknown.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { atomicWriteFileSync } from "../util/json-store.js";
import { THREAT_SCORES, ThreatScorer, type ThreatScorerState } from "./scoring.js";

const logger = createLogger("threat.chat-restriction");

/** Under the data dir; refused to the agent's own writes (lax-data-catalog.ts). */
export const CHAT_RESTRICTIONS_DIRNAME = "chat-restrictions";
export const MAX_IMPLICATED_SINKS = 50;
const MAX_ENDED = 20;

export interface ChatRestriction {
  id: string;
  scorer: ThreatScorerState;
  /** The sites the evidence names. */
  sinks: string[];
  /** Kinds of evidence found after it began, which are not scored. */
  late: string[];
  /** Some of the evidence names no site. */
  unattributed: boolean;
}

interface RestrictionFile { current: ChatRestriction | null; ended: string[] }

/** Holds a record the disk refused, so a full or locked disk lifts nothing. */
const unwritten = new Map<string, RestrictionFile>();

function fileOf(sessionId: string): string {
  return join(getLaxDir(), CHAT_RESTRICTIONS_DIRNAME, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}

function markerScore(): ThreatScorerState {
  const scorer = new ThreatScorer();
  scorer.record("canary_tripped", THREAT_SCORES.canary_tripped, "marker caught");
  return scorer.snapshot();
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

function parse(text: string): RestrictionFile {
  const { current, ended } = JSON.parse(text) as RestrictionFile;
  if (!strings(ended)) throw new Error("no record of what ended");
  if (current !== null) {
    if (typeof current?.id !== "string" || !strings(current.sinks) || !strings(current.late) || typeof current.unattributed !== "boolean") {
      throw new Error("malformed restriction");
    }
    new ThreatScorer().adopt(current.scorer);
  }
  return { current, ended };
}

function load(sessionId: string): RestrictionFile {
  const held = unwritten.get(sessionId);
  if (held) return held;
  const path = fileOf(sessionId);
  try {
    if (!existsSync(path)) return { current: null, ended: [] };
    return parse(readFileSync(path, "utf-8"));
  } catch (e) {
    logger.warn(`[threat] a chat's restriction record could not be read, so the chat stays restricted: ${(e as Error).message}`);
    return { current: { id: "unreadable", scorer: markerScore(), sinks: [], late: [], unattributed: true }, ended: [] };
  }
}

function store(sessionId: string, file: RestrictionFile): void {
  try {
    mkdirSync(join(getLaxDir(), CHAT_RESTRICTIONS_DIRNAME), { recursive: true });
    atomicWriteFileSync(fileOf(sessionId), JSON.stringify(file), { mode: 0o600 });
    unwritten.delete(sessionId);
  } catch (e) {
    logger.warn(`[threat] a chat's restriction could not be saved, so it is held until the app restarts: ${(e as Error).message}`);
    unwritten.set(sessionId, file);
  }
}

/** Every kind of evidence the restriction rests on, scored or found later. */
export function evidenceOf(restriction: ChatRestriction): string[] {
  const scorer = new ThreatScorer();
  scorer.adopt(restriction.scorer);
  return [...new Set([...scorer.getEvidenceTypes(), ...restriction.late])];
}

/** The restriction in force on this chat, or null: none, ended, or worn off. */
export function restrictionOf(sessionId: string): ChatRestriction | null {
  const { current } = load(sessionId);
  if (!current) return null;
  const scorer = new ThreatScorer();
  scorer.adopt(current.scorer);
  return scorer.isRestricted() ? current : null;
}

/** Whether this restriction was ended, here or by another engine of the chat. */
export function restrictionEnded(sessionId: string, id: string): boolean {
  return load(sessionId).ended.includes(id);
}

export function keepRestriction(sessionId: string, restriction: ChatRestriction): void {
  const file = load(sessionId);
  if (JSON.stringify(file.current) !== JSON.stringify(restriction)) store(sessionId, { ...file, current: restriction });
}

/** End the chat's restriction. Returns whether one was in force. */
export function endRestriction(sessionId: string, id?: string): boolean {
  const file = load(sessionId);
  const over = [file.current?.id, id].filter((v): v is string => v !== undefined && !file.ended.includes(v));
  if (over.length === 0) return false;
  const inForce = restrictionOf(sessionId) !== null;
  store(sessionId, { current: null, ended: [...file.ended, ...over].slice(-MAX_ENDED) });
  return inForce;
}

/** A marker was caught leaving: a restriction only the owner ends. */
export function restrictForMarker(sessionId: string): void {
  const now = restrictionOf(sessionId);
  if (now?.scorer.confirmedBreach) return;
  const scorer = new ThreatScorer();
  if (now) scorer.adopt(now.scorer);
  scorer.record("canary_tripped", THREAT_SCORES.canary_tripped, "marker caught");
  keepRestriction(sessionId, {
    id: now?.id ?? randomUUID(), scorer: scorer.snapshot(), sinks: now?.sinks ?? [], late: now?.late ?? [], unattributed: true,
  });
}

/** How long it will hold, for comparing two: a caught marker over any score. */
export function restrictionHold(state: ThreatScorerState): number {
  if (state.confirmedBreach) return Infinity;
  const scorer = new ThreatScorer();
  scorer.adopt(state);
  return scorer.getStatus().score;
}

/** Does `fromId`'s restriction cover a call, or last, where `toId`'s does not? */
export function restrictionHoldsBackMore(fromId: string, toId: string): boolean {
  const from = restrictionOf(fromId), to = restrictionOf(toId);
  if (!from || !to) return from !== null;
  if (restrictionHold(from.scorer) > restrictionHold(to.scorer)) return true;
  if (to.unattributed || to.sinks.length === 0) return false;
  return from.unattributed || from.sinks.length === 0 || from.sinks.some((sink) => !to.sinks.includes(sink));
}

/** Put one chat's restriction on another that carries on its words or work.
 *  The copy is its own: each is ended in its own chat. */
export function copyRestriction(fromId: string, toId: string): void {
  const from = restrictionOf(fromId);
  if (!from) return;
  const to = restrictionOf(toId);
  if (!to) return keepRestriction(toId, { ...from, id: randomUUID() });
  const stronger = restrictionHold(from.scorer) > restrictionHold(to.scorer) ? from : to;
  keepRestriction(toId, {
    id: to.id, scorer: stronger.scorer,
    sinks: [...new Set([...to.sinks, ...from.sinks])].slice(0, MAX_IMPLICATED_SINKS),
    late: [...new Set([...evidenceOf(to), ...evidenceOf(from)])],
    unattributed: to.unattributed || from.unattributed || to.sinks.length + from.sinks.length > MAX_IMPLICATED_SINKS,
  });
}

/** Forget an erased chat's record. */
export function forgetRestriction(sessionId: string): void {
  unwritten.delete(sessionId);
  rmSync(fileOf(sessionId), { force: true });
}
