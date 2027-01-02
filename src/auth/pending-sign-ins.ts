/**
 * The sign-ins the paired phone has begun and not finished: one per provider,
 * each named by a random id the finish must bring back, for ten minutes and a
 * few tries. The flow itself (its PKCE verifier and state) is the provider's
 * own in this folder, and the computer can begin another there; so each id
 * holds the name of its flow, and only that one is finished or cancelled. Kept in
 * memory: a restart ends them, as it ends the flows.
 */
import { randomBytes } from "node:crypto";
import type { SignInProvider } from "./sign-in-notice.js";
import { stateMatches } from "./loopback-callback.js";

/** As long as the provider flows wait. */
export const SIGN_IN_TTL_MS = 10 * 60 * 1000;
export const MAX_SIGN_IN_TRIES = 5;

interface PendingSignIn {
  id: string;
  /** The provider flow it began (sign-in-flow.ts StartedSignIn). */
  flow: string;
  expiresAt: number;
  triesLeft: number;
  /** A try is at the provider: no second one goes beside it. */
  isTrying: boolean;
}

export class PendingSignIns {
  private readonly pending = new Map<SignInProvider, PendingSignIn>();

  /** A sign-in that just started; it takes the place of the one before. */
  begin(provider: SignInProvider, flow: string): { signInId: string; expiresAt: number } {
    const entry = { id: randomBytes(16).toString("hex"), flow, expiresAt: Date.now() + SIGN_IN_TTL_MS, triesLeft: MAX_SIGN_IN_TRIES, isTrying: false };
    this.pending.set(provider, entry);
    return { signInId: entry.id, expiresAt: entry.expiresAt };
  }

  /** Whether what was pasted for the provider's sign-in is being checked: it may be about to connect. */
  isTrying(provider: SignInProvider): boolean {
    return this.pending.get(provider)?.isTrying === true;
  }

  /** Use one try of a flow. "gone": no such sign-in, or it ran out. "busy": a try is under way. */
  takeTry(provider: SignInProvider, signInId: string): { flow: string } | "gone" | "busy" {
    const entry = this.pending.get(provider);
    if (!entry || !stateMatches(signInId, entry.id)) return "gone";
    if (entry.isTrying) return "busy";
    if (Date.now() >= entry.expiresAt || entry.triesLeft <= 0) return "gone";
    entry.triesLeft--;
    entry.isTrying = true;
    return { flow: entry.flow };
  }

  /** The try was not what this sign-in ends on. Whether another may follow; without one it is over. */
  tryAgain(provider: SignInProvider, signInId: string): boolean {
    const entry = this.pending.get(provider);
    if (!entry || entry.id !== signInId) return false;
    entry.isTrying = false;
    if (entry.triesLeft > 0) return true;
    this.pending.delete(provider);
    return false;
  }

  /** It is over, done or not. */
  end(provider: SignInProvider, signInId: string): void {
    if (this.pending.get(provider)?.id === signInId) this.pending.delete(provider);
  }

  /** The user left it: its flow, to cancel. Null for one that is over, or whose try is under way. */
  leave(provider: SignInProvider, signInId: string): string | null {
    const entry = this.pending.get(provider);
    if (!entry || entry.isTrying || !stateMatches(signInId, entry.id)) return null;
    this.pending.delete(provider);
    return entry.flow;
  }
}
