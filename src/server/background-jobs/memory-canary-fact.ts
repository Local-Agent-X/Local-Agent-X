/**
 * The text of the fact the memory self-test (memory-canary.ts) saves and
 * removes. The store keeps no other mark of whose fact it is, so this text is
 * how the job finds one it left behind, and how Settings leaves the job's
 * changes out of the user's list (routes/memory-changes.ts).
 */
/** What every self-test fact starts with, to look one up by. */
export const SELF_TEST_FACT_LEAD = "Internal self-test fact memory-canary-";

/** `nonce` is two base-36 words joined by a dash. */
export const selfTestFact = (nonce: string): string => `${SELF_TEST_FACT_LEAD}${nonce} (auto-removed)`;

/** The whole text of a self-test fact: one that only quotes it is the user's. */
export const isSelfTestFact = (content: string): boolean =>
  /^[0-9a-z]+-[0-9a-z]+ \(auto-removed\)$/.test(content.startsWith(SELF_TEST_FACT_LEAD) ? content.slice(SELF_TEST_FACT_LEAD.length) : "");
