// Pairing another Agent X with this machine, this machine's side. The owner
// opens a short window in Settings (the agent may too, when the owner asks in
// chat: opening one lets nobody in); while it is open, the home network
// listener answers `/pair` (404 otherwise), for one attempt. The exchange:
//
//   commit  { commitment, name }  ->  { attempt, nonce }     the caller's nonce, hashed; this machine's nonce
//   reveal  { attempt, nonce }    ->  { ok }                  the caller's nonce; both screens now show the code
//   claim   { attempt }           ->  { status }              waiting, denied, or allowed with the token, once
//
// Both sides derive the code from both nonces and this machine's certificate
// pin (pairing-code.ts): the caller from the pin its TLS socket saw, this
// machine from its own. The owner compares the two screens and clicks Allow
// here (owner-only, never the agent: the owner's answer to Q4), and the click
// carries the code it was made for, so a click made for one attempt never
// allows another that replaced it; the caller's owner confirms on theirs, and
// only then does the caller claim. The token is made at the claim that finds
// the attempt allowed, handed out in that one answer and stored as its hash
// (peer-auth.ts issuePeerToken); the attempt is then gone, so a replayed
// claim, like a replayed commit or reveal, is refused. The attempt id is what
// the token is handed to: the caller writes it only to a connection showing
// the pin it recorded at the commit (mcp-client/peer-pairing-exchange.ts).
// The peer's name is the one this machine's owner confirmed at Allow, never
// the one the caller sent, which only fills the field in. A name taken by
// the time the claim comes is refused there: the claim hears "denied".
//
// Kept in memory: a restart ends the window and any attempt, and nothing of
// it is on disk until the token's hash is. A window or an attempt that runs
// out is dropped when it does, and `whenLapsed` is told (Settings redraws).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isPeerName } from "./config.js";
import { LapseTimer } from "./lapse-timer.js";
import { commitmentMatches, isPairingCommitment, isPairingNonce, pairingCode, PAIRING_NONCE_BYTES } from "./pairing-code.js";
import type { EnrollmentAnswer } from "./serve-enrollment.js";

/** How long a pairing window waits for the other machine's first message. */
export const PAIRING_WINDOW_MS = 2 * 60_000;
/** How long an attempt has, from its first message, for both owners to compare the code and answer. */
export const PAIRING_FINISH_MS = 3 * 60_000;

type AttemptState = "committed" | "revealed" | "allowed" | "denied";

interface Attempt {
  id: string;
  commitment: string;
  /** What the caller calls itself: shown to fill in the name field, never stored as the peer's name. */
  callerName: string;
  servedNonce: string;
  state: AttemptState;
  code?: string;
  allowedName?: string;
  deadline: number;
}

/** The pairing as this machine's Settings shows it. No nonce, no attempt id. */
export interface PairingView {
  open: boolean;
  /** When the window closes, unless an attempt holds it open. */
  closesAt?: number;
  attempt?: { callerName: string; state: "waiting-for-code" | "compare-codes" | "allowed" | "denied"; code?: string; deadline: number };
}

const NOT_FOUND: EnrollmentAnswer = { status: 404, body: { error: "Not found" } };
const VIEW_STATE: Record<AttemptState, NonNullable<PairingView["attempt"]>["state"]> = {
  committed: "waiting-for-code", revealed: "compare-codes", allowed: "allowed", denied: "denied",
};

/** Whether a presented attempt id is the attempt's: both hashed, so a string of any length or script compares in constant time. */
function sameId(a: string, b: unknown): boolean {
  const hash = (v: string) => createHash("sha256").update(v, "utf-8").digest();
  return typeof b === "string" && timingSafeEqual(hash(a), hash(b));
}

/** A code as a screen shows it ("323 421") or as sent back, without its spaces. */
const digitsOf = (code: string): string => code.replace(/\s+/g, "");

/** What the caller calls itself, cut to a name a peer row could hold, or a stand-in. */
function shownCallerName(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/[^\p{L}\p{N} ._'()-]/gu, "").trim().slice(0, 80).trim() : "";
  return isPeerName(text) ? text : "Another Agent X";
}

export class ServePairing {
  private window: { closesAt: number } | null = null;
  private attempt: Attempt | null = null;
  private lapsed: () => void = () => undefined;
  private readonly lapses: LapseTimer;

  constructor(private readonly now: () => number = Date.now) {
    this.lapses = new LapseTimer(now, () => { this.expire(); return this.nextDeadline(); });
  }

  /** Who is told when a window or an attempt runs out (boot: every open Settings tab). */
  whenLapsed(tell: () => void): void {
    this.lapsed = tell;
  }

  /** Opens a new window; one still open, and any attempt not yet finished, end. */
  open(): PairingView {
    this.attempt = null;
    this.window = { closesAt: this.now() + PAIRING_WINDOW_MS };
    this.changed();
    return this.view();
  }

  /** Closes the window and ends any attempt. */
  close(): void {
    this.window = null;
    this.attempt = null;
    this.changed();
  }

  /** Whether `/pair` has anything to answer: a window open or an attempt under way. Read before a message's body is. */
  answering(): boolean {
    this.expire();
    return this.window !== null || this.attempt !== null;
  }

  /** The name an attempt was allowed under while its claim has not come: taken, though no peer row holds it yet. */
  allowedName(): string | undefined {
    this.expire();
    return this.attempt?.state === "allowed" ? this.attempt.allowedName : undefined;
  }

  view(): PairingView {
    this.expire();
    if (!this.window && !this.attempt) return { open: false };
    const a = this.attempt;
    return {
      open: this.window !== null,
      ...(this.window ? { closesAt: this.window.closesAt } : {}),
      ...(a ? { attempt: { callerName: a.callerName, state: VIEW_STATE[a.state], ...(a.code ? { code: a.code } : {}), deadline: a.deadline } } : {}),
    };
  }

  /**
   * The owner's Allow, under the name they confirmed, for the code their
   * screen showed. Only an attempt whose code is showing can be allowed, and
   * only with that code: an attempt that replaced the one the owner looked
   * at is not allowed by the click made for it.
   */
  allow(name: string, code: string): "allowed" | "no-attempt" | "bad-name" | "code-changed" {
    this.expire();
    if (!isPeerName(name)) return "bad-name";
    if (this.attempt?.state !== "revealed" || !this.attempt.code) return "no-attempt";
    if (digitsOf(code) !== digitsOf(this.attempt.code)) return "code-changed";
    this.attempt.state = "allowed";
    this.attempt.allowedName = name;
    return "allowed";
  }

  /** The owner's Deny: the caller's next claim hears it, and the window is closed. */
  deny(): boolean {
    this.expire();
    if (!this.attempt || this.attempt.state === "denied") return false;
    this.attempt.state = "denied";
    this.window = null;
    this.changed();
    return true;
  }

  /**
   * One `/pair` message from the home network. `pin` is the certificate this
   * listener serves; `issue` makes the token for the name the owner allowed,
   * or gives null when that name is taken by now.
   */
  message(body: unknown, pin: string, issue: (name: string) => string | null): EnrollmentAnswer {
    this.expire();
    const m = body && typeof body === "object" ? body as Record<string, unknown> : {};
    if (m.step === "commit") return this.commit(m);
    const a = this.attempt;
    if (!a || !sameId(a.id, m.attempt)) return NOT_FOUND;
    if (m.step === "reveal") return this.reveal(a, m.nonce, pin);
    if (m.step === "claim") return this.claim(a, issue);
    return { status: 400, body: { error: "Unknown step" } };
  }

  private commit(m: Record<string, unknown>): EnrollmentAnswer {
    // One attempt per window: the window closes as the attempt starts.
    if (!this.window || this.attempt) return NOT_FOUND;
    if (!isPairingCommitment(m.commitment)) return { status: 400, body: { error: "A commitment is required" } };
    this.window = null;
    const servedNonce = randomBytes(PAIRING_NONCE_BYTES).toString("base64url");
    this.attempt = {
      id: randomBytes(24).toString("base64url"), commitment: m.commitment, callerName: shownCallerName(m.name),
      servedNonce, state: "committed", deadline: this.now() + PAIRING_FINISH_MS,
    };
    this.changed();
    return { status: 200, body: { attempt: this.attempt.id, nonce: servedNonce } };
  }

  private reveal(a: Attempt, nonce: unknown, pin: string): EnrollmentAnswer {
    if (a.state !== "committed") return NOT_FOUND;
    if (!isPairingNonce(nonce) || !commitmentMatches(a.commitment, nonce)) {
      // A nonce that is not the committed one ends the attempt: the window had one.
      this.attempt = null;
      this.changed();
      return { status: 403, body: { error: "The pairing failed. Open a new pairing window and try again." } };
    }
    a.code = pairingCode(nonce, a.servedNonce, pin);
    a.state = "revealed";
    return { status: 200, body: { ok: true } };
  }

  private claim(a: Attempt, issue: (name: string) => string | null): EnrollmentAnswer {
    if (a.state === "committed") return NOT_FOUND;
    if (a.state === "revealed") return { status: 200, body: { status: "waiting" } };
    this.attempt = null;
    this.changed();
    const token = a.state === "allowed" ? issue(a.allowedName as string) : null;
    return token ? { status: 200, body: { status: "allowed", token } } : { status: 200, body: { status: "denied" } };
  }

  private nextDeadline(): number | null {
    const deadlines = [this.window?.closesAt, this.attempt?.deadline].filter((d): d is number => d !== undefined);
    return deadlines.length ? Math.min(...deadlines) : null;
  }

  /** Sets the lapse wake for what is held now. */
  private changed(): void {
    this.lapses.set(this.nextDeadline());
  }

  /** Drops what ran out, and tells whoever listens when anything did. */
  private expire(): void {
    const now = this.now();
    let lapsed = false;
    if (this.window && now >= this.window.closesAt) { this.window = null; lapsed = true; }
    if (this.attempt && now >= this.attempt.deadline) { this.attempt = null; lapsed = true; }
    if (lapsed) this.lapsed();
  }
}

let shared: ServePairing | null = null;

/** This process's pairing window, which the home network listener and the Settings routes share. */
export function servePairing(): ServePairing {
  shared ??= new ServePairing();
  return shared;
}
