/**
 * What became of renewing a subscription's sign-in, and the one reading of a failure: the
 * provider refused it (sign in again), it never got an answer that could say so (the network, or
 * the sign-in server failing), or neither can be told. The background timer (refresh.ts), the
 * credential readers and what the user is told (agent-request/unattended-provider.ts) all ask here.
 */
import { RefreshRefusedError } from "../provider-error.js";

export type RenewalFailure = "refused" | "unreachable" | "unknown";

/** The codes that say the grant itself is dead: RFC 6749 and 6750's, and the three the ChatGPT
 *  sign-in server answers with. Every other answer, invalid_client among them, leaves the sign-in be. */
const GRANT_IS_DEAD: ReadonlySet<string> = new Set([
  "invalid_grant", "invalid_token", "unauthorized_client",
  "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated",
]);
const REFUSING: ReadonlySet<number> = new Set([400, 401, 403]);
const NO_ANSWER_YET: ReadonlySet<number> = new Set([408, 425, 429]);
const NETWORK_WORDS = /fetch failed|network|timed? ?out|\b(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b/i;
/** A sign-in that came without a refresh token: there is nothing to renew it with. */
export class NoRefreshTokenError extends Error {}

export function renewalFailureKind(failure: unknown): RenewalFailure {
  if (failure instanceof NoRefreshTokenError) return "refused";
  if (failure instanceof RefreshRefusedError) {
    if (failure.status >= 500 || NO_ANSWER_YET.has(failure.status)) return "unreachable";
    return REFUSING.has(failure.status) && failure.code !== undefined && GRANT_IS_DEAD.has(failure.code) ? "refused" : "unknown";
  }
  const { name = "", message = "" } = failure instanceof Error ? failure : {};
  return name === "TimeoutError" || name === "AbortError" || NETWORK_WORDS.test(message) ? "unreachable" : "unknown";
}

/** Renewing again cannot work: only a new sign-in can. */
export const renewalWasRefused = (failure: unknown): boolean => renewalFailureKind(failure) === "refused";

const FIRST_WAIT_MS = 60_000;
const LONGEST_WAIT_MS = 30 * 60_000;

interface Failed { token: string | undefined; failure: unknown; waitMs: number; until: number }
// How each provider's last renewal failed. A new sign-in has another token, and waits for nothing.
const failed = new Map<string, Failed>();

/**
 * Run a renewal. A token the provider refused is not sent again, and after an answer that cannot
 * be read it is not sent for a minute, then two, up to half an hour: until then this throws what
 * was said last. `attempt` must not follow redirects, so that only the provider's own host is heard.
 */
export async function renewing<T>(provider: string, token: string | undefined, attempt: () => Promise<T>): Promise<T> {
  const last = failed.get(provider);
  const before = last?.token === token ? last : undefined;
  if (before && performance.now() < before.until) throw before.failure;
  try {
    const renewed = await attempt();
    failed.delete(provider);
    return renewed;
  } catch (failure) {
    const kind = renewalFailureKind(failure);
    const waitMs = Math.min(before ? before.waitMs * 2 : FIRST_WAIT_MS, LONGEST_WAIT_MS);
    if (kind === "unreachable") failed.delete(provider);
    else failed.set(provider, { token, failure, waitMs, until: kind === "refused" ? Infinity : performance.now() + waitMs });
    throw failure;
  }
}

export function _resetFailedRenewalsForTests(): void { failed.clear(); }

const lastFailure = new Map<string, RenewalFailure>();

/** A credential is being read: nothing is known against its renewal yet. */
export function renewalStarts(provider: string): void { lastFailure.delete(provider); }

export function renewalFailed(provider: string, failure: unknown): void { lastFailure.set(provider, renewalFailureKind(failure)); }

/** How renewing failed at the last read of `provider`'s credential; undefined when it did not. */
export const renewalFailureOf = (provider: string): RenewalFailure | undefined => lastFailure.get(provider);
