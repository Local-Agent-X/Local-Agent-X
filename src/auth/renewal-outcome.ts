/**
 * What became of renewing a subscription's sign-in, and the one reading of a failure: the
 * provider refused it (sign in again), it never got an answer that could say so (the network, or
 * the sign-in server failing), or neither can be told. The background timer (refresh.ts), the
 * credential readers and what the user is told (agent-request/unattended-provider.ts) all ask here.
 */
import { refreshFailureSays, RefreshRefusedError } from "../provider-error.js";

export type RenewalFailure = "refused" | "unreachable" | "unknown";

const REFUSED = /\b(?:invalid_grant|invalid_client|invalid_token|unauthorized_client|revoked)\b|token has expired|re-login required/i;
// The sign-in server's own answer, whatever its code. A page put in front of it (a firewall's, a hotel's) has none.
const OAUTH_ANSWER = /"error"\s*:/;
const NO_ANSWER_YET: ReadonlySet<number> = new Set([408, 425, 429]);
const NETWORK_WORDS = /fetch failed|network|timed? ?out|\b(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b/i;

export function renewalFailureKind(failure: unknown): RenewalFailure {
  const status = failure instanceof RefreshRefusedError ? failure.status : undefined;
  if (status !== undefined && (status >= 500 || NO_ANSWER_YET.has(status))) return "unreachable";
  if (status === 401 || refreshFailureSays(failure, REFUSED)) return "refused";
  if ((status === 400 || status === 403) && refreshFailureSays(failure, OAUTH_ANSWER)) return "refused";
  if (failure instanceof RefreshRefusedError) return "unknown";
  const { name = "", message = "" } = failure instanceof Error ? failure : {};
  return name === "TimeoutError" || name === "AbortError" || NETWORK_WORDS.test(message) ? "unreachable" : "unknown";
}

/** Renewing again cannot work: only a new sign-in can. */
export const renewalWasRefused = (failure: unknown): boolean => renewalFailureKind(failure) === "refused";

// The refresh token each provider refused last. A new sign-in writes another one.
const refusedTokens = new Map<string, { token: string; failure: Error }>();

/** Throws what `provider` said when it refused this refresh token before: it is not asked again. */
export function failIfRefusedBefore(provider: string, token: string | undefined): void {
  const refused = refusedTokens.get(provider);
  if (refused && refused.token === token) throw refused.failure;
}

/** `failure`, remembered when it refuses the token for good. */
export function rememberRefusal(provider: string, token: string | undefined, failure: Error): Error {
  if (token && renewalWasRefused(failure)) refusedTokens.set(provider, { token, failure });
  return failure;
}

export function _resetRefusedTokensForTests(): void { refusedTokens.clear(); }

const lastFailure = new Map<string, RenewalFailure>();

/** A credential is being read: nothing is known against its renewal yet. */
export function renewalStarts(provider: string): void { lastFailure.delete(provider); }

export function renewalFailed(provider: string, failure: unknown): void { lastFailure.set(provider, renewalFailureKind(failure)); }

/** How renewing failed at the last read of `provider`'s credential; undefined when it did not. */
export const renewalFailureOf = (provider: string): RenewalFailure | undefined => lastFailure.get(provider);
