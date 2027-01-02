/**
 * Agent in Command: the one place that decides what a card does while the
 * owner has the mode on. Every gate that would ask a person names what its
 * question is about (a Consent) and reads the answer here, attended or not.
 *
 * The owner's rules (Peter, 2026-12-06, reports/product-decisions.md), "as
 * close to bypass permission as possible":
 *   action    runs, no card and no inbox item: the card is answered yes
 *   vault-secret  runs too: a secret the owner stored in the vault, handed to a
 *             command, a site or a program without the model seeing it. "If we
 *             have a secret in the vault and we ask to use it, it should just
 *             use it" (Peter, 2026-12-14, reversing the 2026-12-06 refusal).
 *   secret    refused, no card: a credential file, a stored secret's value in
 *             text going out, or what looks like personal data going out. A
 *             string the scan only guesses is a key (random-
 *             looking text, a key shape) is an action and runs: a model name
 *             was refused as a "secret" (2026-12-09), and the owner ruled
 *             guesses run as bypass mode would.
 *   money     still asks: the order click's card, or the inbox for a job
 *   override  still asks: the yes that would ship past a red publish review,
 *             or a publish nobody could review. The review still stops the
 *             agent; the owner decides on its card without leaving the mode
 *             (Peter, 2026-12-18: refusing it told him to turn the mode off
 *             to get that card).
 *
 * It covers the owner's own work only: a turn they or the app started in
 * their chat, and a job or worker whose lineage no one else started
 * (tool-execution/who-asked.ts). Work someone else started and a job pinned
 * to its own profile keep their cards, and so does a chat the user gave a
 * setting of its own (chat-profile.ts). A personal agent's session follows its
 * own switch instead of the owner's mode (agents/types.ts inCommand, owner
 * decision 2026-12-19): on, its chat and runs are commanded as above, except
 * that a card about a planted-looking instruction it read (`exposed`) still
 * asks, and it never gets the owner's controls (commandedTurn). Hard denies are not cards and stay: the security layer, the run rules,
 * the network guard, a policy row's deny, a refusal under every profile.
 */
import type { CallContext } from "../security/layer/types.js";
import { whoAsked } from "../tool-execution/who-asked.js";
import { turnStarterOf } from "../session/turn-starter.js";
import { boundAgentFreedoms } from "../session/agent-binding.js";
import { readOp } from "../ops/op-store.js";
import { chatProfileFor } from "./chat-profile.js";
import { AGENT_IN_COMMAND, getSessionProfile, loadProfileName } from "./profile-store.js";

/** What a card asks the owner for. `vault-secret` is a vault secret used
 *  by a call, its value going from the vault straight to the command or site;
 *  `secret` is a credential or personal data in what the call sends. */
export type Consent = "action" | "vault-secret" | "secret" | "money" | "override" | "exposed";

/** The work a call or card belongs to, as much of it as the asker knows. */
export interface WorkRef {
  sessionId?: string;
  operationId?: string;
  callContext?: CallContext;
}

/** The op's record says it is the owner's (not another user's); an op that
 *  will not read is not taken for theirs. */
function ownersOp(operationId: string): boolean {
  try { return readOp(operationId)?.ownerId === "local-user"; } catch { return false; }
}

/**
 * Agent in Command is on and this is the owner's own work. With no call
 * context, a turn on record makes it a chat call, else an op id makes it
 * background work; with neither, nothing says whose work it is, and it is
 * not taken for the owner's. A background call is judged by its op's
 * lineage, so one with no op id is not taken for theirs either.
 */
export function inCommand(ref: WorkRef): boolean {
  const { sessionId, operationId } = ref;
  const agent = boundAgentFreedoms(sessionId);
  if (agent) {
    if (!agent.inCommand) return false;
  } else if (loadProfileName() !== AGENT_IN_COMMAND || (sessionId && getSessionProfile(sessionId)) || chatProfileFor(ref)) return false;
  if (operationId && !ownersOp(operationId)) return false;
  const callContext = ref.callContext ?? (turnStarterOf(sessionId) ? "local" : operationId ? "delegated" : undefined);
  if (!callContext || (callContext !== "local" && !operationId)) return false;
  const who = whoAsked({ callContext, sessionId, operationId }).kind;
  return who === "you-clean" || who === "you-read-outside" || who === "no-one";
}

/**
 * A chat turn the owner is commanding under the mode: their own message (or
 * the app's) started it, nobody else's. Its self-calls to this server carry the
 * commanded-agent token, which opens the owner's own controls to it as they
 * are open to the owner at a terminal (rbac-agent-denials.ts `commanded`).
 * A scheduled job, a background worker or an API run is never one, even where
 * the mode answers its cards: the owner isn't there commanding it (Peter,
 * 2026-12-15: "as free as you when I'm commanding it but not other workers").
 */
export function commandedTurn(ref: Pick<WorkRef, "sessionId" | "callContext">): boolean {
  return ref.callContext === "local" && !boundAgentFreedoms(ref.sessionId) && inCommand({ sessionId: ref.sessionId, callContext: "local" });
}

/** The rules above, as the gates and the settings' words both read them. */
export const COMMAND_ANSWERS: Record<Consent, "run" | "refuse" | "ask"> = {
  "action": "run",
  "vault-secret": "run",
  "secret": "refuse",
  "money": "ask",
  "override": "ask",
  "exposed": "ask",
};

/**
 * What the mode does with a card about `consent` for this work: "run" (take
 * it as answered yes), "refuse" (no card, the call does not run), or null
 * (the mode is off for this work, or the card asks as it always did).
 */
export function commandAnswer(consent: Consent, ref: WorkRef): "run" | "refuse" | null {
  const answer = COMMAND_ANSWERS[consent];
  return answer === "ask" || !inCommand(ref) ? null : answer;
}

/** The consent a profile risk class asks for. */
export function consentOfRisk(risk: string): Consent {
  return risk === "secrets" ? "vault-secret" : risk === "money" ? "money" : "action";
}

const WEIGHT: Record<Consent, number> = { action: 0, "vault-secret": 1, money: 2, exposed: 3, secret: 4, override: 5 };

/** One card asking for both: the one the mode answers least freely decides. */
export function strongerConsent(a: Consent | undefined, b: Consent): Consent {
  return a !== undefined && WEIGHT[a] >= WEIGHT[b] ? a : b;
}

/** Marks a yes the mode gave, where a card's yes is recorded (a memory save's
 *  provenance, the approval outcome), so it is never read as the owner's click. */
export const COMMAND_GRANT_PREFIX = "agent-in-command:";

let grants = 0;
export function commandGrantId(): string {
  return `${COMMAND_GRANT_PREFIX}${++grants}-${Date.now()}`;
}
