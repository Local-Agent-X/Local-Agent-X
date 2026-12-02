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
import { hasMcpOAuthTokens, mcpOAuthVault } from "./oauth-tokens.js";
import { McpNeedsSignIn } from "./remote-transport-base.js";
import { expandPlaceholdersDeep, LITERAL_TOKEN_MIN, splitPlaceholderRefs } from "./placeholders.js";
import { storedMcpServerProblem } from "./remote-config.js";
import { MCPServerError } from "./rpc-session.js";
import { capMcpServerText, mcpServerTextForLog } from "./server-text.js";
import { describeMcpToolReview, mcpToolReviewAwaitsUser, type MCPToolReview } from "./tool-pin.js";
import type {
  MCPRemoteServerConfig, MCPRemoteTransportKind, MCPRemoteWire, MCPServerConfig, MCPServerOrigin, MCPStdioServerConfig, MCPTool,
} from "./types.js";
import { isRemoteMcpServer } from "./types.js";

/**
 * `needs-sign-in`: the server asked for a bearer token (a 401 with a Bearer
 * challenge, or a sign-in it would not renew), or its entry is set up for
 * OAuth, and no sign-in can answer it; only the user signs in, from Settings.
 * `signed-in`: a sign-in is kept for it. Never a token.
 */
export type MCPRemoteAuthState = "none" | "needs-sign-in" | "signed-in";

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
  /** The transport it is connected over (what `auto` picked); null while not connected. */
  connectedTransport: MCPRemoteWire | null;
  headers: Record<string, string>;
  authState: MCPRemoteAuthState;
  /** A sign-in (an access or refresh token) is kept for it, whatever authState says: Sign out is offered whenever one is. */
  signInKept: boolean;
  origin: MCPServerOrigin | null;
  executionPosture: "remote";
  /** Why it is not connected, when it is not; or, while connected, that its tools changed and wait for review. This client's own words. */
  statusMessage: string | null;
  /**
   * What the server itself wrote about it, kept apart from statusMessage: an
   * error it refused the connect with, or the held tools as it names them.
   * Masked for secrets, at most MCP_SERVER_TEXT_MAX characters, and untrusted
   * (shown as data, wrapped as external content before it reaches the model).
   */
  serverText: string | null;
  /** New or changed tools held back until the user accepts them (tool-pin.ts); null when none wait. */
  toolReview: MCPToolReview | null;
  /** Another Agent X this machine paired with, and its certificate pin; absent for any other server. */
  peer?: { tlsPin: string };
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
  /** A remote server's tools held for review. */
  readonly toolReview?: MCPToolReview | null;
  /** The transport a remote server is connected over. */
  readonly remoteWire?: MCPRemoteWire | null;
  /** A remote server refused a request only the user's sign-in can fix. */
  readonly needsSignIn?: boolean;
  /** Its sign-in's renewal waits on a setting the user can change: what to change. */
  readonly renewalNotice?: string | null;
}

/**
 * One value as Settings shows it. Placeholder references (`${secret:X}`,
 * `${HOME}`) are safe to surface as-is — they're pointers, not secrets. A
 * value with none is masked whole, so a raw token someone pasted into
 * mcp.json against advice never reaches the settings DOM. In a value that
 * mixes the two, every literal word of 8 or more characters outside the
 * references is masked: "Bearer sk-live-abc ${HOME}" shows as
 * "Bearer •••• ${HOME}". A remote server's transport masks the same literal
 * text out of what the server sends back (placeholders.ts).
 */
function maskValue(value: string): string {
  const parts = splitPlaceholderRefs(value);
  if (parts.length === 1) return "••••••••";
  return parts
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\S+/g, word => (word.length >= LITERAL_TOKEN_MIN ? "••••" : word))))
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

/** Why a remote server's last connect failed: this client's own words, and what the server itself said, if it said anything. */
export interface MCPConnectFailure {
  message: string;
  /** The server's own text (a JSON-RPC error it answered with), masked by its transport and cut to MCP_SERVER_TEXT_MAX. Untrusted. */
  serverText: string | null;
  /** The connect was refused for want of the user's sign-in. */
  needsSignIn?: boolean;
}

/** A failed connect as a row keeps it: an error the server answered with is its text, kept apart from this client's. */
export function mcpConnectFailure(serverName: string, e: unknown): MCPConnectFailure {
  if (e instanceof MCPServerError) return { message: `MCP server ${serverName} refused the connect with an error of its own.`, serverText: capMcpServerText(e.message) };
  return { message: e instanceof Error ? e.message : String(e), serverText: null, ...(e instanceof McpNeedsSignIn ? { needsSignIn: true } : {}) };
}

/** Where the server's sign-in stands, as its row shows it. */
function authState(raw: MCPRemoteServerConfig, live: MCPLiveServer | undefined, lastError: MCPConnectFailure | undefined, connected: boolean, kept: boolean): MCPRemoteAuthState {
  if (live?.needsSignIn || (!connected && lastError?.needsSignIn)) return "needs-sign-in";
  if (kept) return "signed-in";
  return raw.auth?.type === "oauth" ? "needs-sign-in" : "none";
}

/** A failed connect as one line for a log or the Test button, which never reach the model: the server's text quoted after this client's. */
export function mcpConnectFailureText(failure: MCPConnectFailure): string {
  // On one line: what the server wrote can neither forge a log line nor turn this one around.
  return failure.serverText === null ? failure.message : `${failure.message} It said: ${mcpServerTextForLog(failure.serverText)}`;
}

/**
 * A connected server's held tools, in the two parts a failed connect keeps:
 * what this client says about them, and what they are (the names the server
 * wrote, masked and cut, as server text).
 */
function reviewStatus(review: MCPToolReview): MCPConnectFailure {
  const said: string[] = [];
  if (mcpToolReviewAwaitsUser(review)) said.push("Tools changed — review. Until you accept, the agent sees only the tools you accepted before.");
  if (review.unusable.length > 0) said.push("Some tools are never offered to the agent: a model cannot be handed them as the server lists them.");
  return { message: said.join(" "), serverText: capMcpServerText(describeMcpToolReview(review)) };
}

/**
 * Why a remote server is not connected: what its last connect attempt
 * failed on (already free of secret values and URL credentials;
 * remote-transport-base.ts). While connected: that its sign-in cannot be
 * renewed until the user changes a setting, else that its tools changed and
 * wait for review. Nothing otherwise, or while disabled or not yet tried.
 */
function remoteStatus(base: MCPServerStatusBase, live: MCPLiveServer | undefined, lastError: MCPConnectFailure | undefined, review: MCPToolReview | null): MCPConnectFailure | null {
  if (base.connected && live?.renewalNotice) return { message: live.renewalNotice, serverText: null };
  if (base.connected && review) return reviewStatus(review);
  if (base.connected || base.disabled) return null;
  return lastError ?? null;
}

function remoteRow(base: MCPServerStatusBase, raw: MCPRemoteServerConfig, live: MCPLiveServer | undefined, lastError: MCPConnectFailure | undefined): MCPRemoteServerStatus {
  const toolReview = (base.connected ? live?.toolReview : null) ?? null;
  const status = remoteStatus(base, live, lastError, toolReview);
  const signInKept = hasMcpOAuthTokens(mcpOAuthVault(), raw.url);
  return {
    ...base,
    kind: "remote",
    url: raw.url,
    transport: raw.transport ?? "auto",
    connectedTransport: (base.connected ? live?.remoteWire : null) ?? null,
    headers: maskSecretValues(raw.headers),
    authState: authState(raw, live, lastError, base.connected, signInKept),
    signInKept,
    origin: raw.origin ?? null,
    executionPosture: getMcpExecutionPosture(raw).effective,
    statusMessage: status?.message ?? null,
    serverText: status?.serverText ?? null,
    toolReview,
    ...(raw.peer === true && typeof raw.tlsPin === "string" ? { peer: { tlsPin: raw.tlsPin } } : {}),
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

/**
 * The row for one configured server; an entry that cannot be used is listed
 * with why, and judged no further. `lastError` is why its last connect failed.
 */
export function mcpServerStatus(
  name: string, raw: MCPServerConfig, live: MCPLiveServer | undefined, dataDir: string, redundant: boolean, lastError?: MCPConnectFailure,
): MCPServerStatus {
  const problem = storedMcpServerProblem(raw);
  const base = baseRow(name, raw, live, redundant, problem === null);
  if (problem !== null) return { ...base, kind: "invalid", error: problem };
  return isRemoteMcpServer(raw) ? remoteRow(base, raw, live, lastError) : stdioRow(base, name, raw, dataDir);
}
