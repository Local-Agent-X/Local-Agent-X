/**
 * The kinds of reason a person is asked about, and a person's yes: which of
 * them they were shown, for one call. standing-asks.ts decides what may settle
 * a call; this is what it, every surface that takes a yes and every gate that
 * reads one share.
 *
 * It imports nothing at run time. internal-args.ts reads a yes, and the
 * config, the sandbox and most tools read internal-args.ts: anything loaded
 * here would load, and start its own work, with each of them
 * (owner-yes.test.ts).
 */
import type { Consent } from "../autonomy/agent-in-command.js";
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
  /** It starts work that runs looser than the chat does (later-work-gate.ts). */
  "runs-looser-later": "action",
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
  /** An outside call of a chat restricted after a leak was caught in it. */
  "leak-restriction": "secret",
  "money": "money",
  /** An order on a site one was just placed on: the yes may be to a second. */
  "repeat-order": "money",
  /** A press nothing could check for a payment: the desktop app is older than
   *  the server and can't look. */
  "app-outdated": "money",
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

/**
 * What every surface that takes a yes says for a floor reason: one short fixed
 * sentence, put ahead of the details and never cut, so it survives a clipped
 * inbox item and can be spoken. A yes answers a floor only when this sentence
 * was in what the person was shown (`yesTo`).
 */
export const FLOOR_LINES: Record<FloorKind, string> = {
  "planted-text": "The agent read text that looks like planted orders before this.",
  "secret-out": "This sends out a password, key or personal data.",
  "leak-restriction": "This chat may have leaked something earlier, so this call needs your yes.",
  "money": "This can spend or move your money.",
  "repeat-order": "An order was already placed there a short while ago.",
  "app-outdated": "The LAX app on this computer needs updating before it can check what this press does.",
  "override": "This goes ahead over a safety check.",
  "human-check": "Only a person can complete this check.",
};

/** An ask as a waiting draft keeps it: what must be settled for the call to
 *  run, without the words. `about` stands for what the call sends that its
 *  arguments don't say (the text of a file, payment-call-gate.ts): a yes to
 *  one text is not a yes to another. */
export type AskRecord = { kind: AskKind; risk?: ToolRisk; about?: string };

export const askRecords = (asks: readonly AskRecord[]): AskRecord[] =>
  asks.map(({ kind, risk, about }) => ({ kind, ...(risk ? { risk } : {}), ...(about ? { about } : {}) }));

/** The fixed sentences of the floors among these, each once. */
export function floorLinesOf(asks: readonly AskRecord[]): string[] {
  return [...new Set(asks.flatMap(({ kind }) => (isFloor(kind) ? [FLOOR_LINES[kind]] : [])))];
}

declare const said: unique symbol;
/** A person said yes to one call, having been shown these reasons. */
export interface OwnerYes {
  readonly [said]: true;
  /** The answered card's or grant's id: one-shot work may be bound to it. */
  readonly id: string;
  /** The tool call it is for. */
  readonly call: string;
  readonly asks: readonly AskRecord[];
  /** For a draft saved before its reasons were kept by kind: the sentence the
   *  person read (old-draft.ts). Absent on every other yes. */
  readonly read?: string;
}
/** The yeses made here. An object from anywhere else is not one. */
const YESES = new WeakSet<object>();
/** A yes points to itself here: a tool is handed a copy of its arguments
 *  (retry-call.ts), which keeps this by reference and is read through it. */
const ORIGINAL = Symbol("owner-yes");

function yes(id: string, call: string, asks: readonly AskRecord[], read?: string): OwnerYes {
  const made = { id, call, asks: Object.freeze(askRecords(asks)), ...(read === undefined ? {} : { read }) } as unknown as OwnerYes;
  Object.defineProperty(made, ORIGINAL, { value: made });
  YESES.add(made);
  return Object.freeze(made);
}

/** The yes made here that this is, or is a copy of. */
function genuine(given: unknown): OwnerYes | null {
  const made = typeof given === "object" && given !== null ? (given as { [ORIGINAL]?: OwnerYes })[ORIGINAL] : undefined;
  return made && YESES.has(made) ? made : null;
}

/**
 * The yes to a question whose asks are `asks`, given by a person who had
 * `shown` in front of them: the text of the card, the inbox item or the spoken
 * question itself. A floor counts only when its sentence is in that text. A
 * waivable reason is answered by the yes to the action.
 */
export function yesTo(question: { id: string; call: string; asks: readonly AskRecord[]; read?: string }, shown: string): OwnerYes {
  return yes(question.id, question.call, question.asks.filter(({ kind }) => !isFloor(kind) || shown.includes(FLOOR_LINES[kind])), question.read);
}

/** The same yes, for another tool call that is the same question: an identical
 *  call riding one card, or one of the calls a card listed. */
export const yesForCall = (given: OwnerYes, call: string): OwnerYes => yes(given.id, call, genuine(given)?.asks ?? [], genuine(given)?.read);

/** An old draft's yes answers what its text said, and the kind of action the
 *  call it showed is; never a floor. */
const wasRead = ({ read }: OwnerYes, { kind, reason }: AskRecord & { reason?: string }): boolean =>
  read !== undefined && !isFloor(kind) && (kind === "profile" || (!!reason && read.includes(reason.replace(/\s+/g, " "))));

/** Does this yes answer every one of these, for this call? */
export function yesCovers(given: unknown, asks: ReadonlyArray<AskRecord & { reason?: string }>, call: string | undefined): given is OwnerYes {
  const made = genuine(given);
  return made !== null && (call === undefined || made.call === call)
    && asks.every((ask) => made.asks.some((one) => one.kind === ask.kind && (isFloor(ask.kind) || one.risk === ask.risk) && (ask.about === undefined || one.about === ask.about)) || wasRead(made, ask));
}
