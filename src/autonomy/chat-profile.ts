/**
 * A chat's own permission setting: one of the five profiles, chosen by the user
 * for one chat in place of the app's setting (autonomy/profile-store.ts), from
 * the desktop's chat or the paired phone (routes/settings/chat-profile.ts).
 *
 * It holds for the chat's own turns and for the workers those start. What else
 * runs under the chat's id is not its turn and goes by the app's setting as if
 * there were no choice: a turn someone else started (an MCP caller, another
 * person on a bridge), one that came in over a messaging channel, a scheduled
 * job, a personal agent's chat. Where the record does not say whose work a call
 * is (no turn on record, a build's loop, a worker found again after a restart),
 * the choice can only hold back more, never less. A turn on the Claude CLI makes
 * its calls through /api/mcp/call, which names the chat in its body: they are
 * the chat's own while its own turn runs. That route takes the operator's token,
 * which could set the choice itself, and is denied to the agent.
 *
 * `chatProfileFor` is the one answer, and approval-decision.ts and
 * agent-in-command.ts the only ones who ask it: every gate goes on asking them.
 * It is read on each call, so a change holds from the next one, in a worker too.
 *
 * Kept beside the transcript for the reason the model pin is
 * (session/model-pin.ts). A choice that can't be read is the strictest profile,
 * never the app's: what it was may have been stricter.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { atomicWriteFileSync, ensureDirFor } from "../util/json-store.js";
import { holdsCallerWrittenText, isHiddenFromChatLists } from "../memory/synthetic-sessions.js";
import { readOp } from "../ops/op-store.js";
import { MAX_HOPS, rootStarterOf } from "../ops/op-starter.js";
import { boundAgentOf } from "../session/agent-binding.js";
import { isPinnableSessionId } from "../session/model-pin.js";
import { declareProcessLocalState } from "../session/process-local-state.js";
import { turnBridgeOf, turnStarterOf } from "../session/turn-starter.js";
import type { WorkRef } from "./agent-in-command.js";
import { AGENT_IN_COMMAND, getSessionProfile, loadAutonomyRulesProfile, loadProfileName } from "./profile-store.js";
import { AGENT_IN_COMMAND_PROFILE, compareProfiles, getProfile, isProfileName, tighterProfile, type Profile, type ProfileName } from "./profiles.js";

const STRICTEST: ProfileName = "Safe";
const choicesFile = (): string => join(getLaxDir(), "session-permission-choices.json");

/** How long a read of the file is reused; a choice made in this process is seen at once. */
const REREAD_AFTER_MS = 1000;

/** `null`: the file is there and can't be read. */
type Choices = Record<string, unknown> | null;
let held: { at: number; file: string; choices: Choices } | null = null;

function readChoices(file: string): Choices {
  if (!existsSync(file)) return {};
  try {
    const { choices } = JSON.parse(readFileSync(file, "utf-8")) as { choices?: unknown };
    return choices && typeof choices === "object" && !Array.isArray(choices) ? choices as Record<string, unknown> : null;
  } catch {
    // Busy for a moment: what was read last still stands.
    return held?.file === file ? held.choices : null;
  }
}

function choicesNow(): Choices {
  const file = choicesFile();
  if (!held || held.file !== file || Date.now() - held.at >= REREAD_AFTER_MS) held = { at: Date.now(), file, choices: readChoices(file) };
  return held.choices;
}

/** Whether a chat can have a choice: not a personal agent's, which has rules of its
 *  own, nor a thread an app or another machine writes into, nor a run's. */
export function mayChoose(sessionId: string): boolean {
  return isPinnableSessionId(sessionId) && !isHiddenFromChatLists(sessionId) && !holdsCallerWrittenText(sessionId) && boundAgentOf(sessionId) === undefined;
}

/** The chat's own choice; undefined when it follows the app's setting. */
export function chatChoiceOf(sessionId: string | undefined): ProfileName | undefined {
  if (!sessionId || !isPinnableSessionId(sessionId)) return undefined;
  const choices = choicesNow();
  if (choices !== null && !Object.hasOwn(choices, sessionId)) return undefined;
  if (!mayChoose(sessionId)) return undefined;
  const choice = choices?.[sessionId];
  return isProfileName(choice) ? choice : STRICTEST;
}

/** Only the user's own routes and what passes a choice on call this. */
export function setChatChoice(sessionId: string, profile: ProfileName | null): void {
  if (!mayChoose(sessionId)) throw new Error("This chat has no permission setting of its own.");
  write(sessionId, profile);
}

function write(sessionId: string, profile: ProfileName | null): void {
  const file = choicesFile();
  const choices = { ...readChoices(file) };
  if (profile) choices[sessionId] = profile; else delete choices[sessionId];
  ensureDirFor(file);
  atomicWriteFileSync(file, JSON.stringify({ choices }, null, 2));
  held = { at: Date.now(), file, choices };
}

// ── The chat's workers ──

/** The chat a worker works for, and whether that chat's own turn started it.
 *  `left`: the choice the chat had when it was erased. */
interface WorkerLink { chatId: string; own: boolean; ignores?: true; left?: ProfileName }
const workerChats = new Map<string, WorkerLink>();
// The worker process would not find the link, so the run stays in this one.
declareProcessLocalState("its chat's permission choice", (sessionId) => {
  const link = workerChats.get(sessionId);
  return link !== undefined && !link.ignores && (link.left ?? chatChoiceOf(link.chatId)) !== undefined;
});

/** Whose turn is running in the chat: its own, one the choice is not for, or none on record. */
function turnIn(sessionId: string): "own" | "not its own" | "unknown" {
  const starter = turnStarterOf(sessionId);
  if (!starter) return "unknown";
  return starter.who === "other" || turnBridgeOf(sessionId) !== null ? "not its own" : "own";
}

/** `workerId` does a piece of `fromId`'s work (a chat's, or another worker's). The
 *  first to say so stands: the door that starts it knows whose turn it was.
 *  `byTheApp`: the app starts it of itself (a build's loop), whoever's turn runs. */
export function linkChatWorker(workerId: string, fromId: string | undefined, byTheApp = false): void {
  if (!fromId || fromId === workerId || workerChats.has(workerId)) return;
  const parent = workerChats.get(fromId);
  if (parent) { workerChats.set(workerId, { ...parent }); return; }
  const turn = byTheApp ? "unknown" : turnIn(fromId);
  workerChats.set(workerId, { chatId: fromId, own: turn === "own", ...(turn === "not its own" ? { ignores: true } : {}) });
}

/** The run ended. */
export function unlinkChatWorker(workerId: string): void {
  workerChats.delete(workerId);
}

/** The chat is erased, and its choice with it. A worker still running keeps what held it back. */
export function forgetChatChoice(sessionId: string): void {
  const choice = chatChoiceOf(sessionId);
  if (choice === undefined) return;
  for (const link of workerChats.values()) if (link.chatId === sessionId) { link.left = choice; link.own = false; }
  write(sessionId, null);
}

// ── Whose call it is ──

/** The choice of the chat an op was started from, for a worker with no link here. */
function choiceUpTheLineage(operationId: string | undefined): ProfileName | undefined {
  let id = operationId;
  for (let hops = 0; id && hops < MAX_HOPS; hops++) {
    let op: ReturnType<typeof readOp>;
    try { op = readOp(id); } catch { return undefined; }
    const choice = chatChoiceOf(op?.canonical?.sessionId ?? undefined) ?? chatChoiceOf(op?.sessionId);
    if (choice) return choice;
    id = op?.parentOpId;
  }
  return undefined;
}

/** The choice that bears on this call, and whether it may be looser than the app's setting. */
function choiceOn({ sessionId, operationId, callContext }: WorkRef): { choice: ProfileName; own: boolean } | undefined {
  if (!sessionId || callContext === "cron") return undefined;
  const link = workerChats.get(sessionId);
  if (link) {
    if (link.ignores) return undefined;
    const choice = link.left ?? chatChoiceOf(link.chatId);
    if (choice) return { choice, own: link.own && rootStarterOf(operationId) === null };
  }
  const choice = chatChoiceOf(sessionId);
  if (choice) {
    const turn = turnIn(sessionId);
    const root = rootStarterOf(operationId);
    if (turn === "not its own" || (turn === "unknown" && root !== null && typeof root === "object")) return undefined;
    return { choice, own: turn === "own" && root === null && callContext !== "delegated" };
  }
  const above = rootStarterOf(operationId) === null ? choiceUpTheLineage(operationId) : undefined;
  return above && { choice: above, own: false };
}

const nobodyChose = (): boolean => {
  const choices = choicesNow();
  return choices !== null && Object.keys(choices).length === 0 && ![...workerChats.values()].some((link) => link.left);
};

/** The profile a call is judged by because of its chat's choice; undefined when
 *  none bears on it, and the app's setting decides as it always did. */
export function chatProfileFor(ref: WorkRef): ProfileName | undefined {
  const { sessionId } = ref;
  if (nobodyChose()) return undefined;
  if (!sessionId || getSessionProfile(sessionId) || boundAgentOf(sessionId) !== undefined) return undefined;
  const on = choiceOn(ref);
  return on && (on.own ? on.choice : tighterProfile(on.choice, loadAutonomyRulesProfile()));
}

// ── Beside the app's setting ──

/** The app's setting as a table, Agent in Command included. */
export function appProfile(): Profile {
  const name = loadProfileName();
  return name === AGENT_IN_COMMAND ? AGENT_IN_COMMAND_PROFILE : getProfile(name);
}

/** What the chat's own turns run under. */
export function chatProfile(sessionId: string): Profile {
  const choice = chatChoiceOf(sessionId);
  return choice ? getProfile(choice) : appProfile();
}

/** A chat that comes from another starts with its choice only where that holds back
 *  more than the app's setting. A looser one was the user's yes for that chat alone. */
export function passOnStricterChoice(fromId: string, toId: string): void {
  const choice = chatChoiceOf(fromId);
  if (choice && mayChoose(toId) && compareProfiles(getProfile(choice), appProfile()) === "stricter") setChatChoice(toId, choice);
}

/** A reused id starts a new chat (session/remove.ts startChatFresh): as with any
 *  other new one, a looser choice does not go along. */
export function startWithoutLooserChoice(sessionId: string): void {
  const choice = chatChoiceOf(sessionId);
  if (choice && compareProfiles(getProfile(choice), appProfile()) === "looser") write(sessionId, null);
}

/** Does `fromId`'s choice hold back more than what `toId` runs under? */
export function choiceHoldsBackMore(fromId: string, toId: string): boolean {
  const link = workerChats.get(fromId);
  if (link?.ignores) return false;
  const from = link?.chatId ?? fromId;
  return chatChoiceOf(from) !== undefined && compareProfiles(chatProfile(from), chatProfile(toId)) === "stricter";
}

export function _resetChatProfilesForTest(): void {
  held = null;
  workerChats.clear();
}
