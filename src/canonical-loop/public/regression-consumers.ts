/**
 * canonical-loop public sub-barrel: the regression audit's blast-radius
 * evidence (which other files use an export a diff changed).
 *
 * The code-worker review at merge time (agency/merge-review.ts) audits a whole
 * branch with the same auditor as the in-turn regression-audit gate, and hands
 * it the same "other files referencing changed exports" list.
 */
export { defaultFindConsumers, extractChangedIdentifiers } from "../turn-loop/regression-audit.js";
