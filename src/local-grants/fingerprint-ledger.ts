// A machine-local ledger of "the operator approved exactly this": each name
// maps to the one fingerprint that was approved for it. A different
// fingerprint for the same name is not approved, so a changed config or a
// changed file asks again. The ledger lives in its own file under the data
// directory, is never synced, and holds only fingerprints.
//
// Used by trusted-mode MCP servers (src/mcp-client/local-trust.ts) and by
// unsigned plugins (src/plugin-system/plugin-grants.ts); each owns how its
// fingerprint is computed and which file its ledger uses.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../util/json-store.js";

type Approvals = Record<string, { fingerprint: string; approvedAt: string }>;

export interface FingerprintLedger {
  /** Whether `name` holds an approval for exactly this fingerprint. */
  isApproved(dataDir: string, name: string, fingerprint: string): boolean;
  /** Approve `fingerprint` for `name`, replacing any earlier one; `null` withdraws the approval. */
  set(dataDir: string, name: string, fingerprint: string | null): void;
  /** The ledger file inside `dataDir`. */
  path(dataDir: string): string;
}

export function fingerprintLedger(fileName: string): FingerprintLedger {
  const path = (dataDir: string) => join(dataDir, fileName);
  // Names come from plugin manifests too, so the map has no prototype: a
  // name like "__proto__" is an ordinary key, never the object's prototype.
  const load = (dataDir: string): Approvals => {
    const approved: Approvals = Object.create(null);
    try {
      const parsed = JSON.parse(readFileSync(path(dataDir), "utf8")) as { approved?: unknown };
      if (parsed.approved && typeof parsed.approved === "object") Object.assign(approved, parsed.approved);
    } catch { /* missing or malformed ledgers fail closed */ }
    return approved;
  };
  return {
    isApproved(dataDir, name, fingerprint) {
      const approved = load(dataDir);
      return Object.hasOwn(approved, name) && approved[name]?.fingerprint === fingerprint;
    },
    set(dataDir, name, fingerprint) {
      const approved = load(dataDir);
      if (fingerprint !== null) approved[name] = { fingerprint, approvedAt: new Date().toISOString() };
      else delete approved[name];
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(path(dataDir), JSON.stringify({ approved }, null, 2) + "\n", { mode: 0o600 });
    },
    path,
  };
}
