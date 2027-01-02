/**
 * What each kind of reason to ask, and each kind of action, is called: the one
 * place those words are written. A card, an inbox item, a settings text and an
 * agent's instructions all take them from here. Which of them ask, run or are
 * refused is never said here: that is worked out from the rules
 * (autonomy/asking-rules-text.ts for settings and instructions, `whyAsked` for a
 * card).
 *
 * The user reads these. Keep them short and plain: no tool names, no names of
 * our own parts.
 */
import type { ToolRisk } from "../tool-registry.js";
import { FLOOR_LINES, isFloor, type AskKind, type AskRecord } from "./owner-yes.js";

export interface ActionText {
  /** The switch that frees it: "Send messages". */
  label: string;
  /** After "it may", "free to": "send messages". */
  doing: string;
  /** After "asks before": "sending messages". */
  before: string;
  /** Several of them waiting in the inbox: "messages". */
  drafts: string;
  /** How far it reaches, where the label alone would undersell it. */
  reach?: string;
}

const SAVED_SECRET = "using a password or key saved in your vault";
/** Where the destination gate asks under every setting but in command
 *  (secret-destinations.ts decideDestination): not for the key's own site, and
 *  not again where the user said yes once. */
export const KEY_TO_NEW_SITE = "sending a password or key saved in your vault for the first time to a site it was not saved for";
/** All that asks where a setting asks about saved keys. */
const KEY_USES = "giving a password or key saved in your vault to a command, filling one in on a web page or copying one, or sending one for the first time to a site it was not saved for";
const PLANTED = "changing anything after it reads text that looks like planted orders";
/** What is recognised as paying is settled in the browser and at the payment
 *  services known here; what is not, the settings say (asking-rules-text.ts). */
const PAYS = "a payment it recognises, in the browser or through a payment service";

/** Every kind of action the profiles and an agent's Permissions decide. */
export const ACTION_TEXTS: Record<ToolRisk, ActionText> = {
  "safe": { label: "Look at things", doing: "look at things", before: "looking at things", drafts: "look-ups" },
  "network-read": { label: "Read the web", doing: "read the web", before: "reading the web", drafts: "look-ups" },
  "workspace-write": { label: "Write files", doing: "write and edit files", before: "writing or editing files", drafts: "file changes" },
  "shell": { label: "Run commands on this computer", doing: "run commands on this computer", before: "running commands on this computer", drafts: "commands", reach: "a command can reach any file or site this computer can" },
  "network-write": { label: "Change things on websites and in connected services", doing: "change things on websites and in connected services", before: "sending a change to a website or a service", drafts: "changes" },
  "external-comms": { label: "Send messages", doing: "send messages", before: "sending messages", drafts: "messages" },
  "destructive": { label: "Delete things", doing: "delete things", before: "deleting things", drafts: "deletions" },
  "money": { label: "Pay", doing: "pay", before: "anything that can pay or move money", drafts: "payments" },
  "secrets": { label: "Use saved passwords and keys", doing: "use passwords and keys saved in your vault", before: SAVED_SECRET, drafts: "uses of a saved key" },
  "publish": { label: "Publish", doing: "publish", before: "publishing", drafts: "posts" },
};

/** What each kind of reason is about, after "asks before". Kinds that are one
 *  thing to the user share their words, and a list says them once. */
export const ASK_TEXTS: Record<AskKind, string> = {
  "profile": "what your settings say to ask about",
  "irreversible": "a command that can't be undone",
  "vault-secret": KEY_USES,
  "policy-rule": "what one of your security rules says to ask about",
  "private-content": "sending private content somewhere you did not name",
  "first-contact": "emailing or messaging someone it has not written to before",
  "figures-unchecked": "sending out figures nobody has checked",
  "control-file": "changing files that control LAX or this computer",
  "claim-clash": "changing files another agent is working on",
  "connect-server": "connecting LAX to something new",
  "tool-confirm": "a step that needs your word",
  "unrecorded-starter": "work with no record of who started it",
  "runs-looser-later": "starting work that runs on its own under a looser setting than the chat's",
  "handler-step": "sending, buying or deleting in Handler mode",
  "outbound-guess": "sending out text that may hold a key",
  "planted-text-in-chat": PLANTED,
  "memory-save": "saving something to memory",
  "tool-card": "a download or a change to one of your agents",
  "unattended-shell": "running a command outside the sandbox with nobody watching",
  "planted-text": PLANTED,
  "secret-out": "sending out a password, a key or personal data",
  "leak-restriction": "an outside call after this chat may have leaked something",
  "money": PAYS,
  "repeat-order": PAYS,
  "app-outdated": PAYS,
  "override": "going ahead over a safety check (refused instead when nobody is watching)",
  "human-check": "a check only a person can complete",
};

/** "a", "a and b", "a, b and c": how a sentence names several things. */
export function andList(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Why this is asked, whole, for a question whose gate wrote no reason of its
 *  own. `who` asks: an agent's name, or the setting's. */
export function whyAsked({ kind, risk }: AskRecord, who: string): string {
  if (isFloor(kind)) return FLOOR_LINES[kind];
  return `${who} asks before ${risk ? ACTION_TEXTS[risk].before : ASK_TEXTS[kind]}.`;
}
