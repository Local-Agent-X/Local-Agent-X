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
