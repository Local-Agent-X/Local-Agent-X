/**
 * Pre-blessed secrets — the canonical source for browser_fill_from_secret's
 * approval ladder (guardrail 3c).
 *
 * A user pre-blesses secret NAMES when delegating an op (op_submit_async's
 * `pre_blessed_secrets`); those names are normalized and stored on
 * op.contextPack.secrets.preBlessed. While that op's status is "running",
 * the fill gate may auto-fill the named secret WITHOUT stopping for first-use
 * approval.
 *
 * Why this is safe — the bypass is narrow by construction:
 *   - It only skips the *first-use approval* rung. Origin binding and the
 *     selector whitelist still run, and the plaintext never reaches the model.
 *   - Liveness is scoped to "running" only, so the bypass closes the instant
 *     the op finishes. A crashed op whose record is stuck at "running" can at
 *     worst auto-fill its secret onto that secret's OWN bound origin — it can
 *     never move the value off-origin or surface it to the model.
 *
 * Disk-based liveness (reading op.status from the store) intentionally replaces
 * the fork's in-process executor map: it works across the supervisor/worker
 * process boundary, where the fork's map did not.
 */

import { opFactsWhere, type OpFacts } from "./op-index.js";

/**
 * Pure core: union the preBlessed secret names across the RUNNING ops in
 * `ops` (the op index's facts, `opFactsOf`). Exported so the gate logic is
 * unit-testable without touching the op store.
 */
export function collectPreBlessedSecrets(ops: Iterable<Pick<OpFacts, "status" | "preBlessed">>): Set<string> {
  const result = new Set<string>();
  for (const op of ops) {
    if (op.status !== "running") continue;
    for (const name of op.preBlessed ?? []) result.add(name);
  }
  return result;
}

/**
 * The live set of pre-blessed secret names, from the op index (op-index.ts).
 *
 * Every vault destination check asks this, and each IMAP tool's availability
 * predicate makes one, so a chat or voice turn asks it several times while
 * building its prompt. The index re-reads only the operation.json files whose
 * size or mtime changed, never one it read as settled, and it keeps the names
 * an op blesses among its facts, so an answer reads no record that did not
 * move. Liveness still comes from disk: an op a worker process moves to or
 * from "running" is seen on the next call, since the supervisor writes
 * operation.json by tmp + rename, which changes its mtime. This used to keep
 * its own scan of the store, which read every op ever run on the first call
 * after a start: 1.9 s of the server's thread on the request that listed the
 * mailboxes while the window was loading (2026-12-02).
 */
export function getActivePreBlessedSecrets(): Set<string> {
  return collectPreBlessedSecrets(opFactsWhere((facts) => facts.status === "running"));
}
