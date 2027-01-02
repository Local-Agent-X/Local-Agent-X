/**
 * The sign-ins the paired phone has begun and not finished: one per provider,
 * each named by a random id the finish must bring back, for ten minutes and a
 * few tries. The flow itself (its PKCE verifier and state) is the provider's
 * own in this folder; this only decides whether a finish may reach it. Kept in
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
  expiresAt: number;
  triesLeft: number;
  /** A try is at the provider: no second one goes beside it. */
  isTrying: boolean;
}

export class PendingSignIns {
  private readonly pending = new Map<SignInProvider, PendingSignIn>();

  /** A sign-in that just started; it takes the place of the one before. */
  begin(provider: SignInProvider): { signInId: string; expiresAt: number } {
    const entry = { id: randomBytes(16).toString("hex"), expiresAt: Date.now() + SIGN_IN_TTL_MS, triesLeft: MAX_SIGN_IN_TRIES, isTrying: false };
    this.pending.set(provider, entry);
    return { signInId: entry.id, expiresAt: entry.expiresAt };
  }

  /** Use one try. "gone": no such sign-in, or it ran out. "busy": a try is under way. */
  takeTry(provider: SignInProvider, signInId: string): "ok" | "gone" | "busy" {
    const entry = this.pending.get(provider);
    if (!entry || !stateMatches(signInId, entry.id)) return "gone";
    if (entry.isTrying) return "busy";
    if (Date.now() >= entry.expiresAt || entry.triesLeft <= 0) return "gone";
    entry.triesLeft--;
    entry.isTrying = true;
    return "ok";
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

  /** It is over, done or not. Whether it was still the provider's current one. */
  end(provider: SignInProvider, signInId: string): boolean {
    return this.pending.get(provider)?.id === signInId && this.pending.delete(provider);
  }
}
