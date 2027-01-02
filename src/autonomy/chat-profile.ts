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
 * Tightening the app's setting leaves a chat with a looser choice as it is: the
 * user picked that level for that chat. A chat with none follows the app at once.
 *
 * Where either chat has a choice, work one hands the other never runs looser than in
 * the chat it came from (looserThereRefusal, holdToOrigin). Where no choice bears on
 * it, nothing here changes anything: an install that sets none runs as it always did. chat-profile.contract.test.ts lists every door it goes through.
 * Work that runs later or by itself, a job, a build or a personal agent, runs under
 * rules of its own: a call from a chat with a choice asks the user first (later-work.ts).
 *
 * Kept beside the transcript for the reason the model pin is
 * (session/model-pin.ts). A choice that can't be read is the strictest profile,
 * never the app's: what it was may have been stricter. A file that can't be read
 * holds every chat so, and nothing writes over it until the user says to
 * (resetChatChoices).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { atomicWriteFileSync, ensureDirFor } from "../util/json-store.js";
import { holdsCallerWrittenText, isHiddenFromChatLists } from "../memory/synthetic-sessions.js";
import { readOp } from "../ops/op-store.js";
import { MAX_HOPS, opsRunningAs, rootStarterOf } from "../ops/op-starter.js";
import { boundAgentFreedoms, boundAgentOf, continuesAgentChat, type BoundAgentFreedoms } from "../session/agent-binding.js";
import { isMessagingSession } from "../session/channel-registry.js";
import { isPinnableSessionId } from "../session/model-pin.js";
import { declareProcessLocalState } from "../session/process-local-state.js";
import { turnBridgeOf, turnStarterOf } from "../session/turn-starter.js";
import type { WorkRef } from "./agent-in-command.js";
import { AGENT_IN_COMMAND, getSessionProfile, loadAutonomyRulesProfile, loadProfileName } from "./profile-store.js";
import { AGENT_IN_COMMAND_PROFILE, compareProfiles, getProfile, isProfileName, looserAnywhere, personalAgentProfile, profileWithinBoth, stricterProfile, tighterProfile, type Profile, type ProfileName } from "./profiles.js";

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
 *  own, nor a thread an app or another machine writes into, nor a run's, nor one held
 *  over a messaging channel, whose turns go by the app's setting. */
export function mayChoose(sessionId: string): boolean {
  return isPinnableSessionId(sessionId) && !isHiddenFromChatLists(sessionId) && !holdsCallerWrittenText(sessionId)
    && !isMessagingSession(sessionId) && boundAgentOf(sessionId) === undefined;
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

/** The file the choices are in can't be read, so every chat that can have one is held to the strictest profile. */
export const choicesUnreadable = (): boolean => choicesNow() === null;

/** Which unreadable file it is: another one, or the same one broken again, answers otherwise. */
export function unreadableChoicesMark(): string {
  const file = choicesFile();
  let text: Buffer | string = "";
  try { text = readFileSync(file); } catch { /* held open by another program, say: its time still tells it apart */ }
  try { return createHash("sha256").update(text).update(String(statSync(file).mtimeMs)).digest("hex"); } catch { return "gone"; }
}

/** Only the user's own route and tests call this. */
export function setChatChoice(sessionId: string, profile: ProfileName | null): void {
  if (!mayChoose(sessionId)) throw new Error("This chat has no permission setting of its own.");
  if (!write(sessionId, profile)) throw new Error("The saved permission settings of your chats can't be read, so none was changed.");
}

/** False, and nothing written, over a file that can't be read: the other chats' choices are in it. */
function write(sessionId: string, profile: ProfileName | null): boolean {
  const file = choicesFile();
  const saved = readChoices(file);
  if (saved === null) return false;
  const choices = { ...saved };
  if (profile) choices[sessionId] = profile; else delete choices[sessionId];
  save(file, choices);
  return true;
}

function save(file: string, choices: Record<string, unknown>): void {
  ensureDirFor(file);
  atomicWriteFileSync(file, JSON.stringify({ choices }, null, 2));
  held = { at: Date.now(), file, choices };
}

/** The user's word, after they were told that every chat follows the app's setting
 *  again. Only for a file that can't be read, which is kept beside the new one.
 *  Throws, in the user's words, when it can't be set aside; it may be tried again. */
export function resetChatChoices(): void {
  if (!choicesUnreadable()) return;
  const file = choicesFile();
  try {
    renameSync(file, `${file}.unreadable-${Date.now()}`);
  } catch (e) {
    throw new Error(`The saved settings file could not be set aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}), so nothing was changed. `
      + `Another program may have it open: close it, or move or rename the file yourself, then choose Start over again. The file is ${file}`);
  }
  save(file, {});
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
 *  `byTheApp`: the app starts it of itself (a build's loop), whoever's turn or worker runs. */
export function linkChatWorker(workerId: string, fromId: string | undefined, byTheApp = false): void {
  if (!fromId || fromId === workerId || workerChats.has(workerId)) return;
  const parent = workerChats.get(fromId);
  if (parent) { workerChats.set(workerId, { ...parent, own: parent.own && !byTheApp }); return; }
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

/** The ops a worker's call may belong to. One made through the Claude CLI names only
 *  the worker, so they are looked up. */
const opsOfWorker = (sessionId: string, operationId: string | undefined): string[] => (operationId ? [operationId] : opsRunningAs(sessionId));

/** Known to be the owner's work, with nobody else's words in it. */
const ownersWork = (ops: readonly string[]): boolean => ops.length > 0 && ops.every((id) => rootStarterOf(id) === null);

/** The sessions an op was started from, nearest first, for a worker with no link here. */
function* sessionsUpTheLineage(operationId: string | undefined): Generator<string> {
  let id = operationId;
  for (let hops = 0; id && hops < MAX_HOPS; hops++) {
    let op: ReturnType<typeof readOp>;
    try { op = readOp(id); } catch { return; }
    if (op?.canonical?.sessionId) yield op.canonical.sessionId;
    if (op?.sessionId) yield op.sessionId;
    id = op?.parentOpId;
  }
}

function choiceUpTheLineage(operationId: string | undefined): ProfileName | undefined {
  for (const sessionId of sessionsUpTheLineage(operationId)) {
    const choice = chatChoiceOf(sessionId);
    if (choice) return choice;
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
    if (choice) return { choice, own: link.own && ownersWork(opsOfWorker(sessionId, operationId)) };
  }
  const choice = chatChoiceOf(sessionId);
  if (choice) {
    const turn = turnIn(sessionId);
    const root = rootStarterOf(operationId);
    if (turn === "not its own" || (turn === "unknown" && root !== null && typeof root === "object")) return undefined;
    return { choice, own: turn === "own" && root === null && callContext !== "delegated" };
  }
  const [op] = opsOfWorker(sessionId, operationId);
  const above = rootStarterOf(op) === null ? choiceUpTheLineage(op) : undefined;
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

/** Looser than the app's setting and stricter in nothing: the user's yes to it was for
 *  that chat alone. One that can't be ranked beside the app's (Autonomous under Agent in
 *  Command) is not: it is what the user picked for the conversation, and without it the
 *  app's would let run what it asks about. */
const onlyLooser = (choice: ProfileName): boolean => compareProfiles(getProfile(choice), appProfile()) === "looser";

/** A chat that comes from another starts with its choice, unless that is only looser
 *  than the app's setting. */
export function passOnStricterChoice(fromId: string, toId: string): void {
  const choice = chatChoiceOf(fromId);
  if (choice && mayChoose(toId) && compareProfiles(getProfile(choice), appProfile()) !== "same" && !onlyLooser(choice)) write(toId, choice);
}

/** A reused id starts a new chat (session/remove.ts startChatFresh): as with any
 *  other new one, a looser choice does not go along. */
export function startWithoutLooserChoice(sessionId: string): void {
  const choice = chatChoiceOf(sessionId);
  if (choice && onlyLooser(choice)) write(sessionId, null);
}

// ── Work handed from one chat to another ──

/** What a personal agent the user set free for this much runs under. */
export const agentsProfile = (freed: BoundAgentFreedoms): Profile => (freed.inCommand ? AGENT_IN_COMMAND_PROFILE : personalAgentProfile(freed.risks));

/** What this work runs under now: a job's own profile, a personal agent's rules, its
 *  chat's choice, or the app's setting. */
export function runsUnder(ref: WorkRef & { sessionId: string }): Profile {
  const pinned = getSessionProfile(ref.sessionId);
  if (pinned) return getProfile(pinned);
  const freed = boundAgentFreedoms(ref.sessionId);
  if (freed) return continuesAgentChat(ref.sessionId) ? stricterProfile(agentsProfile(freed), appProfile()) : agentsProfile(freed);
  const chosen = chatProfileFor(ref);
  return chosen ? getProfile(chosen) : appProfile();
}

/** The loosest that work handed to `sessionId` may meet there. */
function mayRunUnder(sessionId: string): Profile[] {
  const link = workerChats.get(sessionId);
  if (link?.own && !getSessionProfile(sessionId) && boundAgentOf(sessionId) === undefined) return [chatProfile(link.chatId)];
  // A worker found again after a restart has no link: its chat is read off its op.
  if (link || chatChoiceOf(sessionId) === undefined) return [runsUnder({ sessionId })];
  return [chatProfile(sessionId), ...(turnIn(sessionId) === "not its own" ? [appProfile()] : [])];
}

/** A job or a personal agent and a worker of its own. What such a worker runs under was
 *  settled when it was started, and its words to it change nothing of that. */
function ownWorkerOf(fromId: string, toId: string): boolean {
  if (!getSessionProfile(fromId) && boundAgentOf(fromId) === undefined) return false;
  const link = workerChats.get(toId);
  if (link) return link.chatId === (workerChats.get(fromId)?.chatId ?? fromId);
  // Found again after a restart: whose it is is read off its op.
  return opsOfWorker(toId, undefined).some((id) => [...sessionsUpTheLineage(id)].includes(fromId));
}

/** Does a chat's own choice bear on either side? Where none does, work goes where it
 *  always went, whatever a job or a personal agent was set to. */
const aChoiceBears = (fromId: string, toId: string): boolean =>
  chatProfileFor({ sessionId: fromId }) !== undefined || chatChoiceOf(toId) !== undefined || chatProfileFor({ sessionId: toId }) !== undefined;

/** Would `fromId`'s work meet anything looser in `toId` than where it is now? */
export function runsLooserThere(fromId: string, toId: string): boolean {
  if (!aChoiceBears(fromId, toId) || ownWorkerOf(fromId, toId)) return false;
  const from = runsUnder({ sessionId: fromId });
  return mayRunUnder(toId).some((there) => looserAnywhere(there, from));
}

/** Why words from `fromId` may not go into the run `toId`; undefined when they may. */
export function looserThereRefusal(fromId: string | undefined, toId: string): string | undefined {
  if (!fromId || fromId === toId || !runsLooserThere(fromId, toId)) return undefined;
  return "that run may do things without asking that this chat asks the user about first, so it takes no instruction from here. Start a worker of your own for this, or tell the user.";
}

/** `toId`, a chat doing `fromId`'s work, is held to what that work runs under where it
 *  comes from. It only ever tightens, so it may be repeated. */
export function holdToOrigin(toId: string, fromId: string): void {
  // A personal agent's own rules go along with the chat (passed-on-protections.ts).
  if (boundAgentOf(fromId) !== undefined || !mayChoose(toId) || !aChoiceBears(fromId, toId)) return;
  const from = runsUnder({ sessionId: fromId });
  const there = chatProfile(toId);
  if (looserAnywhere(there, from)) write(toId, profileWithinBoth(there, from));
}

export function _resetChatProfilesForTest(): void {
  held = null;
  workerChats.clear();
}
