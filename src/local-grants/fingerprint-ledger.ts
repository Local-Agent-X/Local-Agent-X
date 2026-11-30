// A machine-local ledger of "the operator approved exactly this": each name
// maps to the one fingerprint that was approved for it. A different
// fingerprint for the same name is not approved, so a changed config or a
// changed file asks again. The ledger lives in its own file under the data
// directory, is never synced, and holds fingerprints: the approved thing's,
// and, for a caller that must say what changed (the parts of a set), a
// `detail` of its own made of its parts' fingerprints.
//
// Used by trusted-mode MCP servers (src/mcp-client/local-trust.ts), by
// unsigned plugins (src/plugin-system/plugin-grants.ts) and by remote MCP
// servers' tool lists (src/mcp-client/tool-pin.ts, with a detail); each owns
// how its fingerprint is computed and which file its ledger uses.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../util/json-store.js";

/** One approval: the fingerprint approved, when, and the caller's detail when it keeps one. */
export interface LedgerApproval<D> {
  fingerprint: string;
  approvedAt: string;
  detail?: D;
}

type Approvals<D> = Record<string, LedgerApproval<D>>;

export interface FingerprintLedger<D = never> {
  /** Whether `name` holds an approval for exactly this fingerprint. */
  isApproved(dataDir: string, name: string, fingerprint: string): boolean;
  /** What `name` holds, as written; the caller judges a detail it reads back. */
  approval(dataDir: string, name: string): LedgerApproval<D> | undefined;
  /** Approve `fingerprint` for `name`, replacing any earlier one; `null` withdraws the approval. */
  set(dataDir: string, name: string, fingerprint: string | null, detail?: D): void;
  /** The ledger file inside `dataDir`. */
  path(dataDir: string): string;
}

export function fingerprintLedger<D = never>(fileName: string): FingerprintLedger<D> {
  const path = (dataDir: string) => join(dataDir, fileName);
  // Names come from plugin manifests too, so the map has no prototype: a
  // name like "__proto__" is an ordinary key, never the object's prototype.
  const load = (dataDir: string): Approvals<D> => {
    const approved: Approvals<D> = Object.create(null);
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
    approval(dataDir, name) {
      const approved = load(dataDir);
      const entry = Object.hasOwn(approved, name) ? approved[name] : undefined;
      return entry && typeof entry === "object" && typeof entry.fingerprint === "string" ? entry : undefined;
    },
    set(dataDir, name, fingerprint, detail) {
      const approved = load(dataDir);
      if (fingerprint !== null) {
        approved[name] = { fingerprint, approvedAt: new Date().toISOString(), ...(detail !== undefined ? { detail } : {}) };
      } else {
        delete approved[name];
      }
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(path(dataDir), JSON.stringify({ approved }, null, 2) + "\n", { mode: 0o600 });
    },
    path,
  };
}
