/**
 * Whether a subscription's sign-in could not be used only because renewing it did not get
 * through (no network, the sign-in server down), rather than because the provider refused it.
 * The credential resolvers answer "none" either way, and the user must not be told to sign in
 * again when the sign-in is fine. Each lazy read of a credential says how its own renewal went.
 */
import { refreshFailureSays } from "../provider-error.js";

const interrupted = new Set<string>();

/** A credential is being read: nothing is known against its renewal yet. */
export function renewalStarts(provider: string): void { interrupted.delete(provider); }

export function renewalFailed(provider: string, failure: unknown): void {
  const refused = refreshFailureSays(failure, /\b(invalid_grant|invalid_client|invalid_token|unauthorized_client|revoked)\b|token has expired/i);
  if (!refused) interrupted.add(provider);
}

/** Of the last read of `provider`'s credential. */
export const renewalWasInterrupted = (provider: string): boolean => interrupted.has(provider);
