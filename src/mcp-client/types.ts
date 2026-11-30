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

export interface MCPServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  disabled?: boolean;
  executionMode?: MCPExecutionMode;
  manifest?: MCPSignedManifest;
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
  /** Called with every message the server sends, already parsed. */
  onMessage: ((message: MCPJsonRpcMessage) => void) | null;
  /** Called when the pipe fails or the server goes away; nothing more will arrive. */
  onClose: ((error: Error) => void) | null;
  /** Closes the pipe and ends the server. Safe to call more than once. */
  close(): void;
}

export const PROTOCOL_VERSION = "2025-11-25";
export const REQUEST_TIMEOUT_MS = 30_000;
