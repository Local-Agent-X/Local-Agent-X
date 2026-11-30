import { createHash } from "node:crypto";

import { fingerprintLedger } from "../local-grants/fingerprint-ledger.js";
import type { MCPStdioServerConfig } from "./types.js";

const ledger = fingerprintLedger("mcp-local-trust.json");

export function mcpTrustFingerprint(name: string, config: MCPStdioServerConfig): string {
  const stable = JSON.stringify({
    name,
    command: config.command,
    args: config.args ?? [],
    env: Object.entries(config.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    executionMode: config.executionMode ?? "sandboxed",
    manifest: config.manifest ?? null,
  });
  return createHash("sha256").update(stable).digest("hex");
}

export function isMcpTrustedLocally(dataDir: string, name: string, config: MCPStdioServerConfig): boolean {
  return ledger.isApproved(dataDir, name, mcpTrustFingerprint(name, config));
}

export function setMcpLocalTrust(dataDir: string, name: string, config: MCPStdioServerConfig, approved: boolean): void {
  ledger.set(dataDir, name, approved ? mcpTrustFingerprint(name, config) : null);
}

/**
 * Withdraws whatever approval `name` holds, judged by name alone: a removed
 * entry may be a remote, malformed or hand-edited one that no fingerprint
 * describes, and an approval left behind would trust the next entry added
 * under that name with the same config.
 */
export function revokeMcpLocalTrust(dataDir: string, name: string): void {
  ledger.set(dataDir, name, null);
}

export function __mcpLocalTrustPathForTests(dataDir: string): string {
  return ledger.path(dataDir);
}
