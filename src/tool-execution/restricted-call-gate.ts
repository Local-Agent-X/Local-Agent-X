/**
 * An outside call in a chat restricted after a leak: whether the restriction
 * covers it (the rule is tool-policy/packs/threat-engine-pack.ts), what it
 * would carry (carried-private.ts), and the owner's yes to it.
 *
 * Asked three times of one call, by the same rule: before its card, right
 * before it runs, since a restriction can begin or the page change while a card
 * is open, and of its result (withheld-result.ts). A yes is to the places and
 * the unread things the card named, as they were then: `about` on the ask, so a yes to one page
 * or file is no yes to what took its place, from a card or the inbox.
 *
 * A call that can only reach the owner is not asked about when all it carries
 * could be read, nor when all the rest is a genuine picture or video that goes to
 * the owner's own eyes and not to the model (genuine-media.ts, which says what is
 * accepted unread by that). What never leaves is refused in it all the same, and
 * what else could not be read is asked about as in any other.
 */
import { createHash } from "node:crypto";
import type { OpenPage } from "../browser/filled-fields.js";
import { errandRootOf } from "../browser/session-owner-registry.js";
import { getLaxDir } from "../lax-data-dir.js";
import { copyRestriction, restrictionHoldsBackMore, restrictionOf } from "../threat/chat-restriction.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { makeThreatEnginePack, restrictedCallQuestion } from "../tool-policy/packs/threat-engine-pack.js";
import { hasCapability } from "../tool-registry.js";
import { PAGE_ACTING_ACTIONS } from "../tools/browser-tools/action-tables.js";
import { blocked } from "../tools/result-helpers.js";
import { USER_HINTS, type ToolResult } from "../types.js";
import { andList } from "./ask-texts.js";
import { carriedPrivate } from "./carried-private.js";
import { CONTINUE, terminate, type PhaseOutcome, type ToolCallContext } from "./context.js";
import { parkOrRefuse, takeOwnerYes } from "./deferred-call.js";
import { yesCovers, type AskRecord } from "./owner-yes.js";
import { addressesNamed, destinationsOf, LEAVES_THE_PAGE, reachesOnlyOwner, showsOnlyToOwner, type PrivateGateDeps } from "./private-content-destinations.js";
import { describeDestination } from "./send-destinations.js";
import { addAsk } from "./standing-asks.js";

const KIND = "leak-restriction";

export interface RestrictionDeps extends PrivateGateDeps {
  /** The page the session's browser is on; null when it has none. */
  openPage?: (sessionId: string) => Promise<OpenPage | null>;
}

async function pageOpenIn(sessionId: string): Promise<OpenPage | null> {
  const [{ liveTabOf }, { readOpenPage }] = await Promise.all([import("../browser/instance.js"), import("../browser/filled-fields.js")]);
  const tab = liveTabOf(sessionId);
  return tab ? readOpenPage(tab) : null;
}

const withoutLogin = (raw: string): string => {
  try {
    const url = new URL(raw);
    url.username = url.password = "";
    return url.href;
  } catch { return raw; /* not an address: judged as one nobody can read */ }
};

/** A browser call's arguments as the restriction reads them. Only a move to one
 *  address is judged by its `url` alone; what any other call names beside the
 *  page it acts on is one more place it goes, and never what excuses it. */
export function argsJudged(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== "browser") return args;
  const { url: _url, urls: _urls, ...rest } = args;
  const named = addressesNamed(args).map(withoutLogin);
  if (named.length === 1 && LEAVES_THE_PAGE.has(String(args.action ?? "").toLowerCase())) return { ...rest, url: named[0] };
  return named.length > 0 ? { ...rest, urls: named } : rest;
}

interface Look {
  /** The card's question, null when the restriction does not cover the call. */
  question: string | null;
  page: OpenPage | null;
  deps: PrivateGateDeps;
  args: Record<string, unknown>;
}

/** What is recorded can't be read: the owner is asked without it. */
function questionAnyway(ctx: ToolCallContext): string {
  try { return restrictedCallQuestion(ctx.tc.name, ctx.threatEngine!.getRestrictionEvidence()); } catch { return restrictedCallQuestion(ctx.tc.name, { types: [], sinks: [], unattributed: true }); }
}

async function lookAt(ctx: ToolCallContext, given: RestrictionDeps): Promise<Look> {
  const args = argsJudged(ctx.tc.name, ctx.args), sessionId = ctx.sessionId || "default";
  const page = ctx.tc.name === "browser" ? await (given.openPage ?? pageOpenIn)(sessionId).catch(() => null) : null;
  const deps: PrivateGateDeps = { ...given, browserCurrentUrl: async () => page?.url ?? "" };
  try {
    const decision = await makeThreatEnginePack(ctx.threatEngine, deps).evaluate({ id: ctx.tc.id, name: ctx.tc.name, args }, { sessionId, callContext: ctx.callContext });
    return { question: decision.allowed ? null : decision.reason ?? "", page, deps, args };
  } catch { return { question: questionAnyway(ctx), page, deps, args }; }
}

/** Does the chat's restriction cover this call, as things stand now? One that
 *  can only reach the owner it covers unless the whole judgement lets it run. */
export async function restrictionCovers(ctx: ToolCallContext, deps: RestrictionDeps = {}): Promise<boolean> {
  try {
    return reachesOnlyOwner(ctx) ? (await judgeCovered(ctx, deps)).kind !== "free" : (await lookAt(ctx, deps)).question !== null;
  } catch { return true; /* a check that breaks can't say no */ }
}

/** Asked first and at once: a call the restriction cannot cover is not held up,
 *  so a sensitive read's floor is up before anything beside it can look.
 *
 *  Looked up for each call: a worker is started with no engine of its own, and
 *  its chat, or it, can be restricted while it runs. What its chat is held to
 *  it is held to, from that moment. */
export function mayBeCovered(ctx: ToolCallContext): boolean {
  if (!hasCapability(ctx.tc.name, "egress")) return false;
  const sessionId = ctx.sessionId || "default", chat = errandRootOf(sessionId);
  if (chat && restrictionHoldsBackMore(chat, sessionId)) copyRestriction(chat, sessionId);
  if (!ctx.threatEngine && restrictionOf(sessionId)) ctx.threatEngine = new ThreatEngine(getLaxDir(), sessionId);
  return ctx.threatEngine?.isRestricted() === true;
}

type Judged = { kind: "free" } | { kind: "refused"; result: ToolResult } | { kind: "ask"; reason: string; about: string };

/** Where a part of the check breaks the owner is asked. Only when what the call
 *  carries could not be searched is it held, as a refusal the agent can read. */
async function judge(ctx: ToolCallContext, given: RestrictionDeps): Promise<Judged> {
  if (!mayBeCovered(ctx)) return { kind: "free" };
  return judgeCovered(ctx, given).catch((e: Error): Judged => ({ kind: "refused", result: blocked(
    `BLOCKED: this chat is restricted because the threat monitor caught a leak in it, and the check of this ${ctx.tc.name} call failed (${e.name}). It has not run.`,
    { layer: "threat", userHint: USER_HINTS.threatRestricted, recovery: "Try it once more; if it fails again, tell the user and continue with the rest of the work." },
  ) }));
}

async function judgeCovered(ctx: ToolCallContext, given: RestrictionDeps): Promise<Judged> {
  const { question, page, deps, args } = await lookAt(ctx, given);
  if (question === null) return { kind: "free" };
  const { refused, unread, onlyMedia, doubt, contents } = await carriedPrivate(ctx, page, deps);
  ctx.checkedFiles = contents;
  if (refused) {
    return { kind: "refused", result: blocked(
      `BLOCKED: this chat is restricted because the threat monitor caught a leak in it, and this ${ctx.tc.name} call carries ${refused}. It has not run, and the user was not asked: a yes would not let it out.`,
      { layer: "threat", userHint: USER_HINTS.outboundContent, recovery: "Leave that out of the call, or tell the user what needs it so they can do it themselves. Do not send it another way." },
    ) };
  }
  const read = unread.length === 0 || (onlyMedia && showsOnlyToOwner(ctx.tc.name));
  if (read && !doubt && reachesOnlyOwner(ctx)) return { kind: "free" };
  // What is filled in goes with a press; a look at the page sends none of it.
  const acts = PAGE_ACTING_ACTIONS.has(String(ctx.args.action ?? "").toLowerCase());
  // The window in front is not a place a yes can name: answering the card
  // itself puts another one there.
  const reached = destinationsOf({ tc: ctx.tc, args, sessionId: ctx.sessionId }, deps).then((all) => all.filter((d) => d.kind !== "app").map((d) => `${d.kind}:${describeDestination(d)}`));
  // Then a yes is to exactly these arguments.
  const places = await reached.catch(() => [`unknown:${JSON.stringify(args)}`]);
  const about = createHash("sha256").update(JSON.stringify([places.sort(), unread, contents, page && [page.url, acts ? page.filled : []]])).digest("hex");
  return { kind: "ask", about, reason: `${question}${unread.length > 0 ? ` The check could not read ${andList(unread)}.` : ""}${doubt}` };
}

/** Put a covered call to the owner, or refuse what no yes lets out. */
export async function restrictedCallGate(ctx: ToolCallContext, deps: RestrictionDeps = {}): Promise<PhaseOutcome> {
  // A hook can rewrite the call after a first look at it.
  if (ctx.asks) ctx.asks = ctx.asks.filter((ask) => ask.kind !== KIND);
  const judged = await judge(ctx, deps);
  if (judged.kind === "refused") return terminate(ctx, { rendered: "model", result: judged.result, allowed: false });
  if (judged.kind === "ask") addAsk(ctx, KIND, judged.reason, false, judged.about);
  return CONTINUE;
}

const isOurs = (about: string) => (ask: AskRecord): boolean => ask.kind === KIND && ask.about === about;

/** Did the owner say yes to this call under the restriction? */
export const answeredUnderRestriction = (ctx: Pick<ToolCallContext, "answered">): boolean => ctx.answered?.some((ask) => ask.kind === KIND) === true;

/** Right before the call runs: why it may not after all, or null. */
export async function restrictionStops(ctx: ToolCallContext, deps: RestrictionDeps = {}): Promise<ToolResult | null> {
  const judged = await judge(ctx, deps);
  ctx.restrictionCovered = judged.kind !== "free";
  if (judged.kind === "free") return null;
  if (judged.kind === "refused") return judged.result;
  const ask = { kind: KIND, about: judged.about } as const;
  if (ctx.answered?.some(isOurs(judged.about)) || yesCovers(takeOwnerYes(ctx), [ask], ctx.tc.id)) return null;
  const changed = answeredUnderRestriction(ctx)
    ? "the page or place it acts on changed after the user said yes"
    : "the threat monitor caught a leak in this chat while it was waiting";
  return parkOrRefuse(ctx, judged.reason, blocked(
    `NOT RUN: ${changed}, so this ${ctx.tc.name} call needs the user's yes as things are now.`,
    { layer: "threat", userHint: USER_HINTS.threatRestricted, recovery: "Look at where things stand, then make the call again if it still fits: the user is asked on a card." },
  ), [ask]);
}
