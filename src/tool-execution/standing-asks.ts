/**
 * Which reasons to ask stand on a call, and what may settle each: the one
 * owner of that decision. A gate that finds a reason adds an Ask here
 * (`addAsk`) and keeps finding its own fact; the approval phase
 * (require-approval.ts) lets the call run only once nothing it holds still
 * asks.
 *
 * Every reason is of a kind, and a kind is one of two:
 *
 *  - WAIVABLE: something other than a person's yes on this call may settle it
 *    (the owner's typed words, a site they trust, Agent in Command). Each such
 *    way is a named row of SHORTCUTS.
 *  - FLOOR: planted instructions a personal agent read, money, a secret going
 *    out, an override. Only a person who was shown the reason settles it.
 *    Which kinds are floors follows from their consent, the same fact
 *    autonomy/agent-in-command.ts answers by, so the two cannot disagree.
 *
 * The phase cannot return "continue" itself: it returns a `Cleared`, which
 * only `clears` and `ownerSaidYes` make, and a shortcut naming a floor kind
 * does not compile. A person's yes is a value too, an `OwnerYes`: the reasons
 * they were shown, for one call. It is made from the text a surface put in
 * front of them (`yesTo`), never from the list of what stands, so a yes given
 * to less than all of it settles less than all of it, whichever way it came. Before 2026-12 the reasons were one string, and seven
 * early exits ran a call without looking at it: an agent that had read planted
 * orders saved them to memory unasked.
 */
import { consentOfRisk, strongerConsent, type Consent } from "../autonomy/agent-in-command.js";
import { getProfile } from "../autonomy/profiles.js";
import { ASK_KINDS, type AskKind, type WaivableKind, isFloor, EVERY_KIND, type AskRecord, askRecords, type OwnerYes, yesCovers } from "./owner-yes.js";
import type { ToolRisk } from "../tool-registry.js";

/** One reason a person is asked about a call. */
export interface Ask {
  kind: AskKind;
  /** The risk, for a profile's own ask. */
  risk?: ToolRisk;
  /** What it is about, when the arguments don't say (owner-yes.ts AskRecord). */
  about?: string;
  /** What the card says; absent for the profile's own asks and a memory save,
   *  whose cards have their own words. */
  reason?: string;
  /** An autonomous build settles this one itself (deferred-call.ts
   *  buildRunsUnasked). Never true of a floor. */
  buildRuns: boolean;
}

export const asSentence = (text: string): string => (/[.?!]$/.test(text) ? text : `${text}.`);

/**
 * Put `reason` to the user on this call's card. Reasons are whole sentences,
 * and the same one is never added twice (a hook rewrite re-screens).
 *
 * `buildRuns`: the question is one an autonomous build settles itself (its own
 * project's files, a suspicion about text it read), so a build worker's call
 * goes ahead where any other unattended run is refused. The owner's rule is
 * that as much as possible just runs in a build (Peter, 2026-11-28); what stays
 * his is money, stored secrets, what leaves the machine, and files that
 * control the machine or this app. One reason that is his makes the call his.
 */
export function addAsk(ctx: { asks?: Ask[] }, kind: AskKind, reason: string, buildRuns = false, about?: string): void {
  const sentence = asSentence(reason);
  const asks = (ctx.asks ??= []);
  const settledByBuild = buildRuns && !isFloor(kind);
  const same = asks.find((ask) => ask.kind === kind && ask.reason === sentence && ask.about === about);
  if (same) same.buildRuns &&= settledByBuild;
  else asks.push({ kind, reason: sentence, buildRuns: settledByBuild, ...(about ? { about } : {}) });
}

/** The kind of a rule's card that names only what it asks for. */
export function ruleAskKind(consent: Consent | undefined): AskKind {
  switch (consent) {
    case "secret": return "secret-out";
    case "vault-secret": return "vault-secret";
    case "money": return "money";
    case "override": return "override";
    case "exposed": return "planted-text";
    default: return "policy-rule";
  }
}

/** What the autonomy profile asks before this risk. */
export function profileAsk(risk: ToolRisk): Ask {
  const consent = consentOfRisk(risk);
  const kind = consent === "action" ? "profile" : ruleAskKind(consent);
  return { kind, risk, buildRuns: !isFloor(kind) };
}

/** The reasons as the card and the inbox say them. A floor's comes first: the
 *  inbox clips a long reason, and a yes counts only for what was shown. */
export function reasonsOf(asks: readonly Ask[] | undefined): string | undefined {
  const said = [...(asks ?? [])].sort((a, b) => Number(isFloor(b.kind)) - Number(isFloor(a.kind)))
    .flatMap((ask) => (ask.reason ? [ask.reason] : []));
  return said.length > 0 ? [...new Set(said)].join(" ") : undefined;
}

/** What these ask the owner for: the one Agent in Command answers least freely. */
export function strongestConsent(asks: readonly AskRecord[]): Consent {
  return asks.reduce<Consent>((so, ask) => strongerConsent(so, ASK_KINDS[ask.kind]), "action");
}

// ── What settles an ask ──

const EVERY_WAIVABLE: readonly WaivableKind[] = EVERY_KIND.filter((kind): kind is WaivableKind => !isFloor(kind));

/** The ways a call runs without a card of its own, and the kinds of reason
 *  each one answers. Not a floor kind: that does not compile. */
export const SHORTCUTS = {
  "nothing-asks": [],
  /** The turn's delete card, or Agent in Command, already said yes. */
  "batch-delete": EVERY_WAIVABLE,
  /** The owner chose to publish over the review, on its card. */
  "publish-override": EVERY_WAIVABLE,
  "safe-shell-command": ["profile"],
  "owner-typed-save": EVERY_WAIVABLE,
  "clean-session-save": EVERY_WAIVABLE,
  "trusted-site-save": EVERY_WAIVABLE,
  "own-notes-save": EVERY_WAIVABLE,
  "chat-notes-yes": EVERY_WAIVABLE,
  "tainted-fact-save": EVERY_WAIVABLE,
  "drive-spoken": EVERY_WAIVABLE,
  "in-command": EVERY_WAIVABLE,
  "build-settles": EVERY_WAIVABLE,
} as const satisfies Record<string, readonly WaivableKind[]>;
export type ShortcutName = keyof typeof SHORTCUTS;

/** The kinds a switch of a personal agent's own settles, and which switch. Its
 *  other switches free a risk, which its profile then allows. */
export const SWITCH_SETTLES = {
  "first-contact": "firstContact",
  "private-content": "privateToPublic",
} as const satisfies Partial<Record<WaivableKind, string>>;
export const isSwitched = (kind: AskKind): kind is keyof typeof SWITCH_SETTLES => Object.hasOwn(SWITCH_SETTLES, kind);

/** What the user's trust in a site settles for an agent working there:
 *  submitting its forms, entering private content in them, and saving what it
 *  learned after reading only such sites. Deleting, sending, publishing and
 *  every floor ask there as anywhere. */
const TRUSTED_SITE: { risks: readonly ToolRisk[]; kinds: readonly WaivableKind[] } = {
  risks: ["network-write"], kinds: ["private-content", "memory-save"],
};
export const trustedSiteSettles = ({ kind, risk }: AskRecord): boolean =>
  !isFloor(kind) && (kind === "profile" ? risk !== undefined && TRUSTED_SITE.risks.includes(risk) : TRUSTED_SITE.kinds.includes(kind));

declare const cleared: unique symbol;
/** Nothing standing on the call still asks. Only this module makes one. */
export interface Cleared { readonly [cleared]: true }
const CLEARED = Object.freeze({}) as Cleared;
export const isCleared = (value: unknown): value is Cleared => value === CLEARED;

/** The call may run on this shortcut alone, or null: something still asks. */
export function clears(standing: readonly Ask[], shortcut: ShortcutName): Cleared | null {
  const covers: readonly AskKind[] = SHORTCUTS[shortcut];
  return standing.every((ask) => !isFloor(ask.kind) && covers.includes(ask.kind)) ? CLEARED : null;
}

/** The call may run on this person's yes, or null: it was for another call,
 *  or they were not shown all that stands. */
export function ownerSaidYes(standing: readonly Ask[], given: OwnerYes | null | undefined, call: string): Cleared | null {
  return yesCovers(given, standing, call) ? CLEARED : null;
}

/** The turn's one delete card (unnamed-delete-preauth.ts) said yes to this
 *  call: the floors are the ones it showed, and the yes to the delete itself
 *  answers the rest. */
export function deleteCardSettles(standing: readonly Ask[], given: OwnerYes, call: string): Cleared | null {
  return clears(standing.filter((ask) => !yesCovers(given, [ask], call)), "batch-delete");
}

// ── A waiting draft's asks ──

/** The asks a draft was saved with, or null when they are missing or any of
 *  them cannot be read: nothing is then known to have settled it. */
export function readAskRecords(saved: unknown): AskRecord[] | null {
  if (!Array.isArray(saved) || saved.length === 0) return null;
  const known = saved.every((ask) => {
    if (!ask || typeof ask !== "object") return false;
    const { kind, risk, about } = ask as Record<string, unknown>;
    if (about !== undefined && typeof about !== "string") return false;
    if (typeof kind !== "string" || !Object.hasOwn(ASK_KINDS, kind)) return false;
    // A risk the profiles do not decide would read as one that never asks.
    return risk === undefined ? kind !== "profile" : typeof risk === "string" && Object.hasOwn(getProfile("Safe").rules, risk);
  });
  return known ? askRecords(saved as AskRecord[]) : null;
}
