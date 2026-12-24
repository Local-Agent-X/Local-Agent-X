export type MCPExecutionMode = "sandboxed" | "trusted";

/** The platform cage a sandboxed MCP server runs under. */
export type MCPSandboxBackend = "seatbelt" | "bwrap";

export interface MCPBinaryIdentity {
  kind: "binary";
  resolvedPath: string;
  sha256: string;
}

export interface MCPPackageIdentity {
  kind: "package";
  manager: "npx" | "npm" | "pnpm" | "yarn" | "bunx";
  managerPath: string;
  managerSha256: string;
  name: string;
  version: string;
}

export interface MCPSignedManifest {
  schemaVersion: 1;
  serverName: string;
  version: string;
  publisher: string;
  keyId?: string;
  command: MCPBinaryIdentity | MCPPackageIdentity;
  configFingerprint: string;
  executionMode: MCPExecutionMode;
  signature: string;
}

/** A server LAX runs as a local child process and talks to over stdio. */
export interface MCPStdioServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  disabled?: boolean;
  executionMode?: MCPExecutionMode;
  manifest?: MCPSignedManifest;
}

/** How a remote server is reached: Streamable HTTP, the older HTTP+SSE pair, or whichever the server answers. */
export type MCPRemoteTransportKind = "streamable-http" | "sse" | "auto";

/** The transport a connected remote server is spoken to on: what `auto` picked, or what the entry named. */
export type MCPRemoteWire = Exclude<MCPRemoteTransportKind, "auto">;

/** How LAX authenticates to a remote server. `clientSecretRef` names a vault secret, never the secret itself. */
export interface MCPRemoteAuthConfig {
  type: "none" | "oauth";
  scope?: string;
  clientId?: string;
  clientSecretRef?: string;
  /**
   * The authorization server a configured client belongs to. A sign-in the
   * server sends to any other issuer is refused before the client secret goes
   * anywhere. Unset: the issuer of the client's first sign-in, while it is kept.
   */
  issuer?: string;
}

/**
 * Who added a remote server: the user through Settings (`operator`, trusted on
 * add) or the agent through mcp_add_server (`agent`, added only after the user
 * approved a card naming its URL). Absent on an entry written into mcp.json by
 * hand.
 *
 * Advisory only: it is a field in a file, not a record kept where the agent
 * cannot write. A hand edit (or an approved write to mcp.json) can put any
 * value here, so nothing may read `operator` as proof that nobody needs to
 * review the entry; the tool-list pinning that follows must judge a remote
 * server's tools on its own evidence, never on this stamp.
 */
export type MCPServerOrigin = "operator" | "agent";

/** A server LAX reaches over the network at `url`. No local process, so no sandbox, manifest or integrity pin applies. */
export interface MCPRemoteServerConfig {
  url: string;
  transport?: MCPRemoteTransportKind;
  /** Sent with every request. A credential is a `${secret:NAME}` reference, resolved at each send, only for an address the user approved it for. */
  headers?: Record<string, string>;
  auth?: MCPRemoteAuthConfig;
  disabled?: boolean;
  origin?: MCPServerOrigin;
  /** Another Agent X this machine paired with (peer-pairing.ts); its token is
   *  in the vault under peerTokenSecretName, never in the entry. Written by
   *  pairing only. */
  peer?: true;
  /** That machine's certificate pin as pairing saw it (`fingerprint256`). */
  tlsPin?: string;
}

/** One entry in ~/.lax/mcp.json: a local stdio server or a remote one. */
export type MCPServerConfig = MCPStdioServerConfig | MCPRemoteServerConfig;

/** Whether `name` can name an entry in mcp.json: 1-64 letters, digits, _ or -. */
export function isMcpServerName(name: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(name);
}

/**
 * True for a remote entry: it names a non-empty `url` and no `command`. An
 * entry with both, or neither, is neither kind; the manager lists it as
 * invalid and never connects it (remote-config.ts storedMcpServerProblem).
 */
export function isRemoteMcpServer(config: Partial<MCPStdioServerConfig> | MCPRemoteServerConfig): config is MCPRemoteServerConfig {
  const url = (config as Partial<MCPRemoteServerConfig>).url;
  return typeof url === "string" && url.trim() !== "" && (config as Partial<MCPStdioServerConfig>).command === undefined;
}

export interface MCPConfig {
  servers: Record<string, MCPServerConfig>;
}

export interface MCPTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** The server's own description of the tool's effect (MCP tool annotations). */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

export interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One JSON-RPC 2.0 message on an MCP wire: a request, a response, or a notification. */
export interface MCPJsonRpcMessage {
  jsonrpc?: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/**
 * The pipe one MCP server's JSON-RPC session runs over. It moves whole
 * messages and knows nothing of ids, methods or the handshake; the session
 * (rpc-session.ts) owns those.
 */
export interface MCPTransport {
  /** Opens the pipe (spawns the server for stdio). Rejects if it cannot open. */
  start(): Promise<void>;
  /** True while a sent message can reach the server. */
  readonly writable: boolean;
  /** Sends one message. A caller checks `writable` first. */
  send(message: MCPJsonRpcMessage): void;
  /**
   * The session gave up on its request `id` (timed out, or closed) and has
   * told the caller so: a transport still holding it unsent must never send
   * it, since the caller may ask again. Absent on a transport that does not
   * hold requests back, or does not yet drop the ones it holds.
   */
  abandon?(id: number | string): void;
  /** Called with every message the server sends, already parsed. */
  onMessage: ((message: MCPJsonRpcMessage) => void) | null;
  /**
   * Called when the transport itself failed one request (it could not reach
   * the server, or the reply was unreadable): the text is this client's, not
   * the server's. A transport that cannot fail one request alone (stdio)
   * never calls it.
   */
  onRequestFailed?: ((id: number | string, error: Error) => void) | null;
  /** Called when the pipe fails or the server goes away; nothing more will arrive. */
  onClose: ((error: Error) => void) | null;
  /** Closes the pipe and ends the server. Safe to call more than once. */
  close(): void;
  /**
   * The protocol version the handshake settled on, before the session sends
   * `notifications/initialized`. A transport that carries the version on the
   * wire (Streamable HTTP's MCP-Protocol-Version header) keeps it; stdio has
   * nowhere to put it.
   */
  negotiated?(protocolVersion: string): void;
  /**
   * True when the transport cannot work without a negotiated version (it
   * sends it on every request), so a server that answers `initialize` with
   * none this client speaks is refused. Absent (stdio): such a server is still
   * spoken to, as before version negotiation, with a warning in the log.
   */
  readonly requiresProtocolVersion?: boolean;
}

/** The version this client asks for in `initialize`: the newest it speaks. */
export const PROTOCOL_VERSION = "2025-11-25";
/**
 * Every version a server may answer `initialize` with and still be spoken
 * to: the ones whose tools/list and tools/call this client reads. Over a
 * transport that requires a negotiated version (Streamable HTTP), a server
 * that answers with any other version, or none, is disconnected, as the
 * protocol's version negotiation requires of a client that does not support
 * it; a stdio server is kept, with a warning (MCPTransport.requiresProtocolVersion).
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"];
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * The name an Agent X serving its agent over MCP gives in `initialize`
 * (src/mcp-serve/rpc-server.ts). A server that answers with it is another
 * Agent X to this client: its tools ask that machine's agent, or an app's, to
 * run a turn (tool-facts.ts isPeerMcpTool).
 */
export const AGENT_X_SERVER_NAME = "local-agent-x";
