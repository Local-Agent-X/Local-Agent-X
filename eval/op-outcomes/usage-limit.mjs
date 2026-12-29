/**
 * Did this run fail because the provider account ran out, not because the
 * model did something?
 *
 * On 2026-12-01 the Codex subscription hit its usage limit partway through a
 * dev split. Every case after that failed in about 20 seconds without the model
 * running, and was scored as a model failure (26/96 for an arm that was 25/29
 * before the limit). Each of those cases also retried against the exhausted
 * account, and the same subscription serves the user's own app.
 *
 * Matches only account exhaustion. An ordinary 429 that the adapter retries
 * through is a rate limit, not this: it never reaches a run's errors.
 */
import { SIGN_IN_AGAIN_MESSAGE } from "../../src/anthropic-client/stream-api.ts";
import { BORROWED_SIGN_IN_MESSAGE } from "../../src/auth/storage.ts";

const SIGN_IN_LOST = [SIGN_IN_AGAIN_MESSAGE.split(",")[0], BORROWED_SIGN_IN_MESSAGE.split(":")[0]];
const LIMIT_PATTERNS = [
  /usage_limit_reached/i,
  /usage limit has been reached/i,
  /insufficient_quota/i,
  /credit balance is too low/i,
  /exceeded your current quota/i,
];

/** The first error that says the account is out, or null. */
export function usageLimitOf(errors) {
  return (errors ?? []).find((e) => LIMIT_PATTERNS.some((p) => p.test(String(e)))) ?? null;
}

/**
 * The first error that says the provider sign-in was lost, or null. Like an
 * exhausted account it is not a model result, and every further case would
 * fail the same way: on 2026-12-29 the Claude sign-in died 19 runs into a
 * 50-run sample and the other 31 were scored as model failures. The wording
 * is the product's own, imported so it cannot drift.
 */
export function signInLostOf(errors) {
  return (errors ?? []).find((e) => SIGN_IN_LOST.some((said) => String(e).includes(said))) ?? null;
}
