/**
 * One row of the Settings "MCP Servers" list: a configured server, merged
 * with its live connection and what its config still needs. A stdio row
 * carries its command and the local trust verdicts (sandbox, local approval,
 * signed manifest); a remote row carries its address, transport and auth
 * state, and is never put to the local trust checks: they judge a program on
 * this machine, and a remote server has none.
 */
import { getMcpExecutionPosture } from "./connection.js";
import { isMcpTrustedLocally } from "./local-trust.js";
import { assessMcpManifest, type MCPManifestTrust } from "./manifest.js";
import { expandPlaceholdersDeep } from "./placeholders.js";
import { storedMcpServerProblem } from "./remote-config.js";
import type { MCPRemoteServerConfig, MCPRemoteTransportKind, MCPServerConfig, MCPServerOrigin, MCPStdioServerConfig, MCPTool } from "./types.js";
import { isRemoteMcpServer } from "./types.js";

/** Why a remote server is not connected, until a remote transport exists. */
export const MCP_REMOTE_TRANSPORT_UNAVAILABLE =
  "Remote transport not available yet: this version saves remote MCP servers but cannot connect to them.";

/** `needs-authorization`: the server is set up for OAuth and no sign-in has been done. */
export type MCPRemoteAuthState = "none" | "needs-authorization";

interface MCPServerStatusBase {
  name: string;
  disabled: boolean;
  redundant: boolean;
  connected: boolean;
  toolCount: number;
  tools: string[];
  missingSecrets: string[];
}

export interface MCPStdioServerStatus extends MCPServerStatusBase {
  kind: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
  executionMode: "sandboxed" | "trusted";
  executionPosture: "sandboxed" | "trusted" | "blocked";
  sandboxBackend: "seatbelt" | "bwrap" | null;
  locallyTrusted: boolean;
  manifestTrust: MCPManifestTrust;
  publisher: string | null;
  publisherName: string | null;
  signedVersion: string | null;
  manifestKeyId: string | null;
  manifestMessage: string | null;
}

export interface MCPRemoteServerStatus extends MCPServerStatusBase {
  kind: "remote";
  url: string;
  /** As configured; an entry that names none reads as `auto`. */
  transport: MCPRemoteTransportKind;
  headers: Record<string, string>;
  authState: MCPRemoteAuthState;
  origin: MCPServerOrigin | null;
  executionPosture: "remote";
  /** Why it is not connected, when it is not. */
  statusMessage: string | null;
}

/** An entry in mcp.json that is neither a usable local nor remote server; never connected. */
export interface MCPInvalidServerStatus extends MCPServerStatusBase {
  kind: "invalid";
  /** Why the entry cannot be used (remote-config.ts storedMcpServerProblem). */
  error: string;
}

export type MCPServerStatus = MCPStdioServerStatus | MCPRemoteServerStatus | MCPInvalidServerStatus;

/** The live side of a row: the connection, when there is one. */
export interface MCPLiveServer {
  readonly connected: boolean;
  getTools(): MCPTool[];
}

const PLACEHOLDER_RE = /(\$\{[^}]+\})/;
/** A literal word this long could be a token; a shorter one ("Bearer", "Token") is a scheme or a label. */
const MASKED_WORD_MIN = 8;

/**
 * One value as Settings shows it. Placeholder references (`${secret:X}`,
 * `${HOME}`) are safe to surface as-is — they're pointers, not secrets. A
 * value with none is masked whole, so a raw token someone pasted into
 * mcp.json against advice never reaches the settings DOM. In a value that
 * mixes the two, every literal word of 8 or more characters outside the
 * references is masked: "Bearer sk-live-abc ${HOME}" shows as
 * "Bearer •••• ${HOME}".
 */
function maskValue(value: string): string {
  if (!PLACEHOLDER_RE.test(value)) return "••••••••";
  return value.split(PLACEHOLDER_RE)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\S+/g, word => (word.length >= MASKED_WORD_MIN ? "••••" : word))))
    .join("");
}

/** Env and headers both. */
function maskSecretValues(values?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values || {})) out[k] = maskValue(v);
  return out;
}

function baseRow(name: string, raw: MCPServerConfig, live: MCPLiveServer | undefined, redundant: boolean, valid: boolean): MCPServerStatusBase {
  const tools = live?.getTools().map(t => t.name) ?? [];
  return {
    name,
    disabled: !!raw.disabled,
    redundant,
    connected: live?.connected ?? false,
    toolCount: tools.length,
    tools,
    // An unusable entry may lack the fields expansion reads.
    missingSecrets: valid ? expandPlaceholdersDeep(raw).missing : [],
  };
}

function remoteRow(base: MCPServerStatusBase, raw: MCPRemoteServerConfig): MCPRemoteServerStatus {
  return {
    ...base,
    kind: "remote",
    url: raw.url,
    transport: raw.transport ?? "auto",
    headers: maskSecretValues(raw.headers),
    authState: raw.auth?.type === "oauth" ? "needs-authorization" : "none",
    origin: raw.origin ?? null,
    executionPosture: getMcpExecutionPosture(raw).effective,
    statusMessage: base.connected ? null : MCP_REMOTE_TRANSPORT_UNAVAILABLE,
  };
}

function stdioRow(base: MCPServerStatusBase, name: string, raw: MCPStdioServerConfig, dataDir: string): MCPStdioServerStatus {
  const locallyTrusted = isMcpTrustedLocally(dataDir, name, raw);
  const manifest = assessMcpManifest(dataDir, name, raw);
  const posture = getMcpExecutionPosture(raw, locallyTrusted, manifest.trust === "verified");
  return {
    ...base,
    kind: "stdio",
    command: raw.command,
    args: raw.args ?? [],
    env: maskSecretValues(raw.env),
    executionMode: posture.requested,
    executionPosture: posture.effective,
    sandboxBackend: posture.sandboxBackend,
    locallyTrusted,
    manifestTrust: manifest.trust,
    publisher: manifest.publisher ?? null,
    publisherName: manifest.publisherName ?? null,
    signedVersion: manifest.version ?? null,
    manifestKeyId: manifest.keyId ?? null,
    manifestMessage: manifest.reason ?? null,
  };
}

/** The row for one configured server; an entry that cannot be used is listed with why, and judged no further. */
export function mcpServerStatus(name: string, raw: MCPServerConfig, live: MCPLiveServer | undefined, dataDir: string, redundant: boolean): MCPServerStatus {
  const problem = storedMcpServerProblem(raw);
  const base = baseRow(name, raw, live, redundant, problem === null);
  if (problem !== null) return { ...base, kind: "invalid", error: problem };
  return isRemoteMcpServer(raw) ? remoteRow(base, raw) : stdioRow(base, name, raw, dataDir);
}
