/**
 * What the app knows about a chat, and the limits it is under, as they pass to
 * a session that comes from it. The one list, for all three kinds:
 *
 *  - "goes on": the same conversation in another chat (session/chat-goes-on.ts);
 *  - "linked chat": a chat of its own, opened on a brief this one wrote
 *    (session/linked-chat.ts; a research collab's members, session/collab-run.ts);
 *  - "worker": a run that does a piece of this one's work and ends
 *    (canonical-loop/delegated-session-lineage.ts).
 *
 * The rule is one: a child never has more room than the session it came from.
 * Marks and limits go along; a yes, and whatever the user set free, does not.
 * Each is a copy, so what the user clears in one stands in the other. Where a
 * kind differs, its cell says how or why not. A list per kind had each found
 * short of protections another passed on: a private chat's offered chat sent
 * its brief to a cloud model, and a read-only chat's worker wrote files.
 *
 * chat-goes-on.stores.test.ts finds every per-chat store in the source and
 * fails until it is a row here or says there why it stays behind for all three.
 *
 * READS say what is in the words handed over, so they pass again whenever words
 * do. LIMITS pass once, when the child starts: passed again, they would undo
 * what the user has lifted there since.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isEnforcedPlanMode, setEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";
import { continuePrivateContent, propagatePrivateContent } from "../data-lineage/private-content.js";
import { holdToOrigin, linkChatWorker, passOnStricterChoice, runsLooserThere } from "../autonomy/chat-profile.js";
import { getSessionProfile } from "../autonomy/profile-store.js";
import { passOnPaymentSites } from "../browser/payment-memory.js";
import { propagateExternalIngestion } from "../data-lineage/external.js";
import { continueTaint, propagateTaint } from "../data-lineage/index.js";
import { passOnHidden } from "../hidden-on-cards.js";
import { isSessionBreached, markSessionBreach } from "../threat/canaries.js";
import { copyRestriction, restrictionHoldsBackMore } from "../threat/chat-restriction.js";
import { inheritInjectionExposure, sessionExposed } from "../tool-execution/injection-exposure.js";
import { humanMessageCount } from "../tool-execution/unnamed-delete-gate.js";
import { agentBindings, boundAgentOf } from "./agent-binding.js";
import { continueSessionPolicy, hasToolLimit, limitWorkerTools, sessionPolicyHoldsBackMore } from "./policy.js";
import { isPrivateSession, keepCopyPrivate, markSessionPrivate } from "./private-session.js";

export type ChildKind = "goes on" | "linked chat" | "worker";

export interface ChatOpening {
  /** What the new chat opens on. */
  messages: readonly ChatCompletionMessageParam[];
  /** The app sends its first message, so that one is not the user writing. */
  appSpeaksFirst?: boolean;
}

/** A linked chat opens empty and its first message is the brief, sent by the app. */
export const OPENS_ON_BRIEF: ChatOpening = { messages: [], appSpeaksFirst: true };

type PassOn = (fromId: string, toId: string, opening: ChatOpening) => void;

interface Protection {
  /** The store it is kept in, as chat-goes-on.stores.test.ts names it. */
  store: string;
  /** How it passes to each kind, or why it does not. */
  to: Record<ChildKind, PassOn | string>;
}

interface Limit extends Protection {
  /** Is `fromId` under it where `toId` is not? For handing work to a chat that
   *  already has a life of its own, which cannot take the limit on. */
  lackedBy: (toId: string, fromId: string) => boolean;
  /** How a refusal names it: "this chat …". */
  says: string;
  /** It ends when the user next writes, so work may be handed over with it
   *  (passOnWithTask) instead of refused: the other chat takes it on as well. */
  goesWithTask?: true;
  /** It is on a job's own work, done by the job or by its workers, and on
   *  nothing else the job leaves behind. */
  onWorkOnly?: true;
}

// Every cell calls what it names when it runs, never holds it from when this file
// loads: the turn loop loads this file, and some of those modules load the loop.
const same = (pass: PassOn): Record<ChildKind, PassOn> => ({ "goes on": pass, "linked chat": pass, worker: pass });

export const READS: Readonly<Record<string, Protection>> = {
  // Never released.
  "outside content": { store: "src/data-lineage/external.ts#externalIngestSessions", to: same((from, to) => { propagateExternalIngestion(from, to); }) },
  // A declassified read is gone from the first session, so there is nothing of
  // it to pass on. One still running has given the first nothing yet, and will
  // give another chat nothing: on a chat that lasts, its mark would never clear.
  "sensitive reads": {
    store: "src/data-lineage/taint.ts#sessionTaint",
    to: { "goes on": (from, to) => { continueTaint(from, to); }, "linked chat": (from, to) => { continueTaint(from, to); }, worker: (from, to) => { propagateTaint(from, to); } },
  },
  // The links pages showed go only with the words they stood in.
  "private reads": {
    store: "src/data-lineage/private-content.ts#bySession",
    to: {
      "goes on": (from, to) => continuePrivateContent(from, to),
      "linked chat": (from, to) => { propagatePrivateContent(from, to); },
      worker: (from, to) => { propagatePrivateContent(from, to); },
    },
  },
  // Where a payment was under way, so the shop's last button still asks there.
  "payment pages": { store: "src/browser/payment-memory.ts#paymentSites", to: same((from, to) => passOnPaymentSites(from, to)) },
  // Only that no card shows them: the yes to use one stays in its chat.
  "pasted secrets": { store: "src/hidden-on-cards.ts#hidden", to: same((from, to) => passOnHidden(from, to)) },
};

export const LIMITS: Readonly<Record<string, Limit>> = {
  // A worker's model is already the chat's (agents/invoke.ts resolveAgentModel,
  // ops/tools/shared.ts chatModelFor), so only the mark goes.
  "private chat": {
    store: "src/session/private-session.ts (disk)",
    to: {
      "goes on": (from, to) => keepCopyPrivate(from, to),
      "linked chat": (from, to) => keepCopyPrivate(from, to),
      worker: (from, to) => { if (isPrivateSession(from) && !isPrivateSession(to)) markSessionPrivate(to); },
    },
    lackedBy: (to, from) => isPrivateSession(from) && !isPrivateSession(to),
    says: "is private",
  },
  "session policy": {
    store: "src/session/policy.ts#sessionPolicies",
    to: {
      "goes on": (from, to) => continueSessionPolicy(from, to),
      "linked chat": (from, to) => continueSessionPolicy(from, to),
      worker: (from, to) => continueSessionPolicy(from, to),
    },
    lackedBy: (to, from) => sessionPolicyHoldsBackMore(to, from),
    says: "is limited by its session policy",
  },
  "a job's tool limit": {
    store: "src/session/policy.ts#workerToolLimits",
    to: {
      "goes on": "it ends with the job's work, and nothing would take it off a chat that lasts",
      "linked chat": "it ends with the job's work, and nothing would take it off a chat that lasts",
      worker: (from, to) => limitWorkerTools(from, to),
    },
    lackedBy: (to, from) => hasToolLimit(from) && !hasToolLimit(to),
    says: "is held to the tools of a job",
    onWorkOnly: true,
  },
  // The user's Plan toggle. Once they approve the plan the chat is out of it,
  // and what it starts from then on is too.
  "plan mode": {
    store: "src/canonical-loop/instruction-ledger/plan-mode.ts#ENFORCED_SESSIONS",
    to: same((from, to) => { if (isEnforcedPlanMode(from)) setEnforcedPlanMode(to, true); }),
    lackedBy: (to, from) => isEnforcedPlanMode(from) && !isEnforcedPlanMode(to),
    says: "is in plan mode",
  },
  // How much it may do without asking. A choice only looser than the app's setting stays
  // behind: it was for that chat. A chat it offers does this one's work, so it is held
  // to what that runs under here. A worker reads its chat's as it is at each call, so
  // it is linked, not handed a copy.
  "the chat's permission setting": {
    store: "src/autonomy/chat-profile.ts (disk)",
    to: {
      "goes on": (from, to) => passOnStricterChoice(from, to),
      "linked chat": (from, to) => { passOnStricterChoice(from, to); holdToOrigin(to, from); },
      worker: (from, to) => linkChatWorker(to, from),
    },
    // A personal agent's rules are the row below. What a job leaves behind for no chat
    // in particular (a waiting note) goes by the reader's rules, as it always has.
    lackedBy: (to, from) => boundAgentOf(from) === undefined && !(to === UNLIMITED && getSessionProfile(from)) && runsLooserThere(from, to),
    says: "asks you before things that would run without asking there",
  },
  // Outside calls stay paused until an /approve in that session.
  "caught canary": {
    store: "src/threat/canaries.ts#breachedSessions",
    to: same((from, to) => { if (isSessionBreached(from)) markSessionBreach(to); }),
    lackedBy: (to, from) => isSessionBreached(from) && !isSessionBreached(to),
    says: "is paused after a security marker was caught leaving",
  },
  // Outside calls ask first, until an /approve there or quiet time.
  "leak restriction": {
    store: "src/threat/chat-restriction.ts (disk)",
    to: same(copyRestriction),
    lackedBy: (to, from) => restrictionHoldsBackMore(from, to),
    says: "asks you before outside calls, after a leak was caught",
  },
  // Until the user next writes there; nobody writes to a worker.
  "planted instruction": {
    store: "src/tool-execution/injection-exposure.ts#exposures",
    to: {
      "goes on": exposedUntilUserWrites,
      "linked chat": exposedUntilUserWrites,
      worker: (from, to) => { inheritInjectionExposure(from, to); },
    },
    lackedBy: (to, from) => sessionExposed(from) && !sessionExposed(to),
    says: "read text that looks like a planted instruction",
    goesWithTask: true,
  },
  // Its tools, stored secrets, connectors, mailboxes and browser are read off
  // whose chat it is, so the new one is another chat with that agent, not its
  // standing chat, and with none of what the user let it do unasked.
  "a personal agent's limits": {
    store: "src/session/agent-binding.ts (disk)",
    to: {
      "goes on": (from, to) => agentBindings().setContinued(to, from),
      "linked chat": (from, to) => agentBindings().setContinued(to, from),
      worker: "the user gives an agent worker runs as a capability of its own (agents/personal-capabilities.ts `workers`): "
        + "a worker does the piece with its own kit, which the agent's list does not name",
    },
    lackedBy: (to, from) => boundAgentOf(from) !== undefined && boundAgentOf(from) !== boundAgentOf(to),
    says: "is a personal agent's, with that agent's tools only",
  },
};

function exposedUntilUserWrites(fromId: string, toId: string, opening: ChatOpening): void {
  inheritInjectionExposure(fromId, toId, humanMessageCount(opening.messages) + (opening.appSpeaksFirst ? 1 : 0));
}

function pass(list: Readonly<Record<string, Protection>>, fromId: string, toId: string, kind: ChildKind, opening: ChatOpening): void {
  if (!fromId || !toId || fromId === toId) return;
  for (const { to } of Object.values(list)) {
    const how = to[kind];
    if (typeof how !== "string") how(fromId, toId, opening);
  }
}

/** What `fromId` has read is what `toId` is handed words of. May be repeated. */
export function passOnReads(fromId: string, toId: string, kind: ChildKind): void {
  pass(READS, fromId, toId, kind, OPENS_ON_BRIEF);
}

/** The limits `fromId` is under now hold in `toId`. Once, before it does anything. */
export function passOnLimits(fromId: string, toId: string, kind: ChildKind, opening: ChatOpening = OPENS_ON_BRIEF): void {
  pass(LIMITS, fromId, toId, kind, opening);
}

/** Why `fromId` may not hand work to the chat `toId`, which was there before and
 *  is not under the same limits; undefined when it may. */
export function handOverRefusal(fromId: string, toId: string): string | undefined {
  const lacking = Object.values(LIMITS).filter((limit) => !limit.goesWithTask && limit.lackedBy(toId, fromId)).map((limit) => limit.says);
  return lacking.length > 0 ? `This chat ${lacking.join(" and ")}, and that chat is not under the same limits, so it cannot do this chat's work.` : undefined;
}

/** What is on `fromId` until the user next writes goes with the work it hands to
 *  the chat `toId`, and is lifted there when the user next writes there.
 *  `messages`: that chat's, the task among them. */
export function passOnWithTask(fromId: string, toId: string, messages: ChatOpening["messages"]): void {
  pass(Object.fromEntries(Object.entries(LIMITS).filter(([, limit]) => limit.goesWithTask)), fromId, toId, "linked chat", { messages });
}

/** No chat has this id, so it is under no limit. */
const UNLIMITED = "no-chat";

/** The limits on `fromId` that its workers take on, as a refusal names them: what
 *  something it leaves behind, for a run nobody starts from here, would escape. */
export function limitsWorkersTake(fromId: string): string[] {
  return Object.values(LIMITS)
    .filter((limit) => !limit.goesWithTask && !limit.onWorkOnly && typeof limit.to.worker !== "string" && limit.lackedBy(UNLIMITED, fromId))
    .map((limit) => limit.says);
}
