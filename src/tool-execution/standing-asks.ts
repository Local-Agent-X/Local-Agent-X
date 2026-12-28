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
 * does not compile. Before 2026-12 the reasons were one string, and seven
 * early exits ran a call without looking at it: an agent that had read planted
 * orders saved them to memory unasked.
 */
import { consentOfRisk, strongerConsent, type Consent } from "../autonomy/agent-in-command.js";
import { getProfile } from "../autonomy/profiles.js";
import type { ToolRisk } from "../tool-registry.js";

/** Consents only a person's yes on this call answers. */
type FloorConsent = "secret" | "money" | "override" | "exposed";

/** Every kind of reason, with what it asks the owner for. */
export const ASK_KINDS = {
  /** The autonomy profile asks for this risk (`risk` on the ask). */
  "profile": "action",
  /** An operation nothing can undo, confirmed under a profile that allows it. */
  "irreversible": "action",
  /** A vault secret used by a command, a site or a program. */
  "vault-secret": "vault-secret",
  /** A tool policy or security rule permits the call only with a yes. */
  "policy-rule": "action",
  "private-content": "action",
  "first-contact": "action",
  "figures-unchecked": "action",
  "control-file": "action",
  "claim-clash": "action",
  "connect-server": "action",
  /** The tool says this call needs the user (ToolDefinition.confirmWithUser). */
  "tool-confirm": "action",
  /** Nobody on record started the work this call belongs to. */
  "unrecorded-starter": "action",
  /** Handler mode's question before a step that sends, buys or deletes. */
  "handler-step": "action",
  /** Text going out that the scan only guesses is a key. */
  "outbound-guess": "action",
  /** An ordinary chat acts after reading a planted-looking instruction. */
  "planted-text-in-chat": "action",
  "memory-save": "action",
  /** A card a tool raises itself: a download's release, an agent's change. */
  "tool-card": "action",
  "unattended-shell": "action",
  /** A personal agent acts after reading a planted-looking instruction. */
  "planted-text": "exposed",
  /** A credential or personal data in what the call sends or hands over. */
  "secret-out": "secret",
  "money": "money",
  "override": "override",
  /** Only a person can do it (a CAPTCHA): no setting ever answers it. */
  "human-check": "override",
} as const satisfies Record<string, Consent>;

export type AskKind = keyof typeof ASK_KINDS;
export type FloorKind = { [K in AskKind]: (typeof ASK_KINDS)[K] extends FloorConsent ? K : never }[AskKind];
export type WaivableKind = Exclude<AskKind, FloorKind>;

const FLOOR_CONSENTS: ReadonlySet<Consent> = new Set<FloorConsent>(["secret", "money", "override", "exposed"]);
export const isFloor = (kind: AskKind): kind is FloorKind => FLOOR_CONSENTS.has(ASK_KINDS[kind]);
export const EVERY_KIND = Object.keys(ASK_KINDS) as AskKind[];
const EVERY_WAIVABLE: readonly WaivableKind[] = EVERY_KIND.filter((kind): kind is WaivableKind => !isFloor(kind));

/** One reason a person is asked about a call. */
export interface Ask {
  kind: AskKind;
  /** The risk, for a profile's own ask. */
  risk?: ToolRisk;
  /** What the card says; absent for the profile's own asks and a memory save,
   *  whose cards have their own words. */
  reason?: string;
  /** An autonomous build settles this one itself (deferred-call.ts
   *  buildRunsUnasked). Never true of a floor. */
  buildRuns: boolean;
}

/** An ask as a waiting draft keeps it: what must be settled for the call to
 *  run, without the words. */
export type AskRecord = Pick<Ask, "kind" | "risk">;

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
export function addAsk(ctx: { asks?: Ask[] }, kind: AskKind, reason: string, buildRuns = false): void {
  const sentence = asSentence(reason);
  const asks = (ctx.asks ??= []);
  const settledByBuild = buildRuns && !isFloor(kind);
  const same = asks.find((ask) => ask.kind === kind && ask.reason === sentence);
  if (same) same.buildRuns &&= settledByBuild;
  else asks.push({ kind, reason: sentence, buildRuns: settledByBuild });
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

/** The call may run on a person's yes, given to a card that showed these
 *  kinds of reason, or null: they were not shown all that stands. */
export function ownerSaidYes(standing: readonly Ask[], shown: readonly AskKind[]): Cleared | null {
  return standing.every((ask) => shown.includes(ask.kind)) ? CLEARED : null;
}

/** What the turn's one delete card shows: the files, and the planted text
 *  when the session read some (unnamed-delete-preauth.ts). */
export const SHOWN_ON_PLANTED_DELETE_CARD: readonly AskKind[] = [...EVERY_WAIVABLE, "planted-text"];

// ── A waiting draft's asks ──

export const askRecords = (asks: readonly AskRecord[]): AskRecord[] =>
  asks.map(({ kind, risk }) => ({ kind, ...(risk ? { risk } : {}) }));

/** The asks a draft was saved with, or null when they are missing or any of
 *  them cannot be read: nothing is then known to have settled it. */
export function readAskRecords(saved: unknown): AskRecord[] | null {
  if (!Array.isArray(saved) || saved.length === 0) return null;
  const known = saved.every((ask) => {
    if (!ask || typeof ask !== "object") return false;
    const { kind, risk } = ask as Record<string, unknown>;
    if (typeof kind !== "string" || !Object.hasOwn(ASK_KINDS, kind)) return false;
    // A risk the profiles do not decide would read as one that never asks.
    return risk === undefined ? kind !== "profile" : typeof risk === "string" && Object.hasOwn(getProfile("Safe").rules, risk);
  });
  return known ? askRecords(saved as AskRecord[]) : null;
}
