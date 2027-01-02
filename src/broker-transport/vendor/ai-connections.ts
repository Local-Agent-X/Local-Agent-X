// The AI providers the desktop is connected to, as the phone sees them, over the device
// http tunnel.
//
// The phone can list them, do a subscription sign-in (Claude, ChatGPT, Grok) for one that is
// not connected or whose sign-in was lost, and disconnect one. The desktop owns the sign-in: it builds the
// provider's address, keeps the PKCE verifier and the state, checks what comes back and
// stores the tokens. The phone opens the address in its own browser and sends back what the
// user copied there. No answer here ever carries a token or a key, and a phone can neither
// send nor remove an API key. To change the account of a connected one, it is disconnected first.

import { asNumber, asRecord, asString, type Rec } from "./guards.js";

/** Which AI providers the desktop knows, and where each stands (GET). */
export const AI_CONNECTIONS_PATH = "/api/ai-connections";
/** Start a sign-in (POST, no body): answers AiSignInStart. A new one replaces the last, unless
 *  what was pasted for that one is being checked. */
export const aiSignInPath = (id: string): string => `${AI_CONNECTIONS_PATH}/${encodeURIComponent(id)}/sign-in`;
/** Finish it (POST, AiSignInFinish): answers `{ ok: true }`. */
export const aiSignInFinishPath = (id: string): string => `${aiSignInPath(id)}/finish`;

/** Leave it (POST, AiSignInCancel): the desktop stops waiting. Answers `{ ok: true }`, also for
 *  one that is over already. One whose paste is being checked goes on. */
export const aiSignInCancelPath = (id: string): string => `${aiSignInPath(id)}/cancel`;

/** Disconnect it (POST, no body): the desktop signs out of the subscription. Answers `{ ok: true }`,
 *  also when it was disconnected already; an `error` sentence when it is still connected. */
export const aiDisconnectPath = (id: string): string => `${AI_CONNECTIONS_PATH}/${encodeURIComponent(id)}/disconnect`;

export type AiConnectionState =
  | "connected"
  /** It was signed in, and the provider refuses to renew it: only a new sign-in helps. */
  | "sign_in_again"
  | "not_connected";

/** What the user copies in the browser to finish a sign-in. */
export type AiConnectStep =
  /** A code the provider's page shows. */
  | "paste_code"
  /** The whole address the browser ends on, a page of the desktop's own that the phone cannot reach. */
  | "paste_address";

export interface AiConnection {
  id: string;
  label: string;
  state: AiConnectionState;
  /** What it is, or would be, connected with; null when the desktop names none this build knows. */
  method: "subscription" | "key" | "local" | null;
  /** How the phone may connect it now: what it can end on, the likeliest first. Empty: on the
   *  computer only, or it is connected already. */
  connect: AiConnectStep[];
  /** Whether the phone may disconnect it now: a subscription, connected or signed out, that the
   *  desktop can really sign out of. A desktop from before this says nothing, which reads as no. */
  disconnect: boolean;
}

export interface AiSignInStart {
  /** Names this sign-in; finishing takes it back. */
  signInId: string;
  /** The provider's page, for the phone's browser. */
  authUrl: string;
  /** What the user may have to copy there, the likeliest first. Never empty. */
  finish: AiConnectStep[];
  /** When the desktop stops waiting (epoch ms, by its clock). */
  expiresAt: number;
}

export interface AiSignInFinish {
  signInId: string;
  /** The code or the address, as copied. */
  pasted: string;
}

export interface AiSignInCancel {
  signInId: string;
}

/** Why the desktop said no, in `code` beside the `error` sentence. */
export type AiSignInRefusal =
  /** Not what this sign-in ends on. The sign-in still waits: copy again. */
  | "wrong_paste"
  /** It ran out of time or tries, or another one replaced it. Start again. */
  | "expired"
  /** The provider did not accept it. Start again. */
  | "not_accepted"
  /** The provider is connected: a sign-in does not replace it, disconnect it first. */
  | "already_connected"
  /** The sign-in could not be started on the desktop. */
  | "unavailable";

const STATES: ReadonlySet<string> = new Set<AiConnectionState>(["connected", "sign_in_again", "not_connected"]);
const METHODS: ReadonlySet<string> = new Set(["subscription", "key", "local"]);
const STEPS: ReadonlySet<string> = new Set<AiConnectStep>(["paste_code", "paste_address"]);
const REFUSALS: ReadonlySet<string> = new Set<AiSignInRefusal>(["wrong_paste", "expired", "not_accepted", "already_connected", "unavailable"]);

/** The steps this build knows; a later one is left out. */
const stepsIn = (raw: unknown): AiConnectStep[] =>
  Array.isArray(raw) ? raw.filter((step): step is AiConnectStep => typeof step === "string" && STEPS.has(step)) : [];

function parseAiConnection(raw: unknown): AiConnection | null {
  const row = asRecord(raw);
  const id = asString(row?.id);
  const state = asString(row?.state);
  if (row === null || !id || state === null || !STATES.has(state)) return null;
  const method = asString(row.method);
  return {
    id,
    label: asString(row.label) || id,
    state: state as AiConnectionState,
    method: method !== null && METHODS.has(method) ? (method as AiConnection["method"]) : null,
    connect: stepsIn(row.connect),
    disconnect: row.disconnect === true,
  };
}

/** The list; a row this build cannot read is left out. Null when it is no list at all. */
export function parseAiConnections(raw: unknown): AiConnection[] | null {
  const rows = asRecord(raw)?.providers;
  if (!Array.isArray(rows)) return null;
  return rows.map(parseAiConnection).filter((row): row is AiConnection => row !== null);
}

/** Null when a field is missing, or when it ends on nothing this build can ask the user for. */
export function parseAiSignInStart(raw: unknown): AiSignInStart | null {
  const msg = asRecord(raw);
  const signInId = asString(msg?.signInId);
  const authUrl = asString(msg?.authUrl);
  const expiresAt = asNumber(msg?.expiresAt);
  const finish = stepsIn(msg?.finish);
  if (!signInId || !authUrl || expiresAt === null || finish.length === 0) return null;
  return { signInId, authUrl, finish, expiresAt };
}

/** Null for a body that is not one. What was pasted is not judged here. */
export function parseAiSignInFinish(raw: unknown): AiSignInFinish | null {
  const msg = asRecord(raw);
  const signInId = asString(msg?.signInId);
  const pasted = asString(msg?.pasted);
  return signInId && pasted !== null ? { signInId, pasted } : null;
}

/** Null for a body that names no sign-in. */
export function parseAiSignInCancel(raw: unknown): AiSignInCancel | null {
  const signInId = asString(asRecord(raw)?.signInId);
  return signInId ? { signInId } : null;
}

/** Null for a reason this build does not know: show the sentence. */
export function parseAiSignInRefusal(raw: unknown): AiSignInRefusal | null {
  const code = asString(raw);
  return code !== null && REFUSALS.has(code) ? (code as AiSignInRefusal) : null;
}

/** An AI was connected or disconnected on the desktop, by whoever did it. A client that
 *  shows the list reads AI_CONNECTIONS_PATH again. */
export type AiConnectionsChangedFrame = { type: "settings_changed"; settings: { aiConnections: true } & Rec };

export function isAiConnectionsChangedFrame(raw: unknown): raw is AiConnectionsChangedFrame {
  const msg = asRecord(raw);
  return msg !== null && msg.type === "settings_changed" && asRecord(msg.settings)?.aiConnections === true;
}
