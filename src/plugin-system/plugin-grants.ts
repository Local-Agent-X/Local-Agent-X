// The operator's one-time grants that let an unsigned plugin load. A grant is
// bound to the plugin's exact executable hash (its id, manifest bytes, entry
// file and every file under its folder, plugin-tree-hash.ts), so a changed,
// added or removed file asks again. Plugins signed by a trusted
// publisher need no grant. The ledger itself is the shared machine-local
// fingerprint ledger (src/local-grants/), in <lax data dir>/plugin-grants.json.
import { createHash } from "node:crypto";

import { getLaxDir } from "../lax-data-dir.js";
import { fingerprintLedger } from "../local-grants/fingerprint-ledger.js";

const ledger = fingerprintLedger("plugin-grants.json");

export const PLUGIN_GRANT_HASH_RE = /^[a-f0-9]{64}$/;

/** The hash a grant binds to; also the plugin's executable provenance on the tool surface. */
export function pluginExecutableHash(id: string, manifestHash: string, entryHash: string, treeHash: string): string {
  return createHash("sha256").update(`plugin:${id}\nmanifest:${manifestHash}\nentry:${entryHash}\ntree:${treeHash}`).digest("hex");
}

export function isPluginGranted(id: string, hash: string): boolean {
  return ledger.isApproved(getLaxDir(), id, hash);
}

/** Grant exactly `hash` for plugin `id`, or withdraw its grant with `null`. */
export function setPluginGrant(id: string, hash: string | null): void {
  if (hash !== null && !PLUGIN_GRANT_HASH_RE.test(hash)) throw new Error("Plugin grant hash must be a sha256 hex digest");
  ledger.set(getLaxDir(), id, hash);
}

/** An unsigned plugin with no grant for its current hash. Carries the hash the operator would approve. */
export class PluginApprovalRequiredError extends Error {
  constructor(readonly pluginId: string, readonly grantHash: string) {
    super(`Plugin "${pluginId}" is unsigned and needs your approval (hash ${grantHash})`);
    this.name = "PluginApprovalRequiredError";
  }
}
