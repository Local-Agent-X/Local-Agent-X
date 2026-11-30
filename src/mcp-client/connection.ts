import { createLogger } from "../logger.js";
import { getLaxDir } from "../lax-data-dir.js";
import { isSeatbeltAvailable, seatbeltProfileLoads } from "../sandbox/seatbelt.js";
import { isBwrapAvailable, bwrapGuardedRuns } from "../sandbox/bwrap.js";
import type { ToolResult } from "../types.js";
import { isRemoteMcpServer, type MCPExecutionMode, type MCPRemoteServerConfig, type MCPSandboxBackend, type MCPStdioServerConfig, type MCPTool } from "./types.js";
import { verifyOrTrust } from "./integrity.js";
import { assessMcpManifest, mcpRuntimeSourceFingerprint } from "./manifest.js";
import { MCPRpcSession } from "./rpc-session.js";
import { type MCPStdioLaunch, MCPStdioTransport } from "./stdio-transport.js";
import { forgetMcpServerTools, recordMcpServerTools } from "./tool-facts.js";

export { buildWindowsMcpSpawn, cmdQuote } from "./windows-spawn.js";

const logger = createLogger("mcp-client");

let sandboxBackend: MCPSandboxBackend | null | undefined;

export function getMcpSandboxBackend(): MCPSandboxBackend | null {
  if (sandboxBackend !== undefined) return sandboxBackend;
  if (process.platform === "darwin" && isSeatbeltAvailable() && seatbeltProfileLoads(undefined, "guarded")) {
    sandboxBackend = "seatbelt";
  } else if (process.platform === "linux" && isBwrapAvailable() && bwrapGuardedRuns()) {
    sandboxBackend = "bwrap";
  } else {
    sandboxBackend = null;
  }
  return sandboxBackend;
}

export interface MCPExecutionPosture {
  requested: MCPExecutionMode;
  effective: "sandboxed" | "trusted" | "blocked";
  sandboxBackend: MCPSandboxBackend | null;
  trustedOnly: boolean;
}

/** A server reached over the network asks for no local execution at all. */
export interface MCPRemoteExecutionPosture {
  requested: "remote";
  effective: "remote";
  sandboxBackend: null;
  trustedOnly: false;
}

/**
 * How a server runs here. A remote server is `remote` on every platform: LAX
 * starts no process for it, so there is nothing to sandbox or trust locally,
 * and the host's sandbox support does not enter into it.
 */
export function getMcpExecutionPosture(config: Pick<MCPStdioServerConfig, "executionMode">, locallyTrusted?: boolean, publisherTrusted?: boolean): MCPExecutionPosture;
export function getMcpExecutionPosture(config: MCPRemoteServerConfig): MCPRemoteExecutionPosture;
export function getMcpExecutionPosture(
  config: Pick<MCPStdioServerConfig, "executionMode"> | MCPRemoteServerConfig,
  locallyTrusted = false,
  publisherTrusted = false,
): MCPExecutionPosture | MCPRemoteExecutionPosture {
  if (isRemoteMcpServer(config)) return { requested: "remote", effective: "remote", sandboxBackend: null, trustedOnly: false };
  const requested = config.executionMode ?? "sandboxed";
  const backend = getMcpSandboxBackend();
  if (requested === "trusted") {
    return { requested, effective: locallyTrusted || publisherTrusted ? "trusted" : "blocked", sandboxBackend: backend, trustedOnly: backend === null };
  }
  return {
    requested,
    effective: backend ? "sandboxed" : "blocked",
    sandboxBackend: backend,
    trustedOnly: backend === null,
  };
}

export function __setMcpSandboxBackendForTests(value: MCPSandboxBackend | null | undefined): void {
  sandboxBackend = value;
}

/**
 * One configured MCP server: the trust gate (signed manifest, integrity pin,
 * local approval, execution posture) that decides whether and how it may
 * run, the stdio transport that runs it, and the JSON-RPC session over it.
 */
export class MCPConnection {
  private transport: MCPStdioTransport | null = null;
  private session: MCPRpcSession | null = null;
  private initializationComplete = false;
  private tools: MCPTool[] = [];
  readonly serverName: string;
  // Uppercase env-key names whose value came from a vault ${secret:...} — exempt
  // from the credential strip in buildMcpChildEnv (the legitimate injection path).
  private readonly exemptEnvKeys: ReadonlySet<string>;

  constructor(serverName: string, private config: MCPStdioServerConfig, secretEnvKeys: readonly string[] = [],
    private locallyTrusted = false, private trustConfig: MCPStdioServerConfig = config, private dataDir: string = getLaxDir()) {
    this.serverName = serverName;
    this.exemptEnvKeys = new Set(secretEnvKeys.map(k => k.toUpperCase()));
  }

  async connect(): Promise<void> {
    const transport = new MCPStdioTransport(this.authorizeLaunch());
    const session = new MCPRpcSession(transport, this.serverName, {
      onNotification: (method) => this.onServerNotification(method),
      // A child that exits mid-handshake leaves its group for disconnect() to reap.
      onClose: () => { if (this.initializationComplete) transport.close(); },
    });
    this.transport = transport;
    this.session = session;
    try {
      await transport.start();
      this.tools = await session.initialize();
      recordMcpServerTools(this.serverName, this.tools);
      this.initializationComplete = true;
      logger.info(`[mcp:${this.serverName}] Connected — ${this.tools.length} tools: ${this.tools.map(t => t.name).join(", ")}`);
    } catch (e) {
      this.disconnect();
      throw e;
    }
  }

  /** The trust gate: throws unless this exact server may run, and says how it runs. */
  private authorizeLaunch(): MCPStdioLaunch {
    const manifest = assessMcpManifest(this.dataDir, this.serverName, this.trustConfig, { recordAcceptance: true });
    if (manifest.trust === "invalid") {
      throw new Error(`MCP server "${this.serverName}" signed manifest verification failed: ${manifest.reason}.`);
    }
    const publisherTrusted = manifest.trust === "verified";
    const posture = getMcpExecutionPosture(this.config, this.locallyTrusted, publisherTrusted);
    if (posture.effective === "blocked") {
      throw new Error(
        `MCP server "${this.serverName}" was not started: requested execution is not authorized. ` +
        `Use guarded mode where supported, or approve this exact configuration from authenticated Settings for trusted execution.`,
      );
    }

    // Signed identities replace TOFU; fallback entries retain the local pin.
    const verdict = publisherTrusted
      ? { ok: true as const, firstTrust: false, sha256: manifest.sha256!, resolvedPath: manifest.resolvedPath! }
      : verifyOrTrust(this.serverName, this.config.command);
    if (!verdict.ok) {
      throw new Error(`MCP server "${this.serverName}" integrity check failed: ${verdict.reason}. ${verdict.userHint}`);
    }
    if (verdict.firstTrust) {
      logger.info(`MCP server "${this.serverName}" trusted on first connect (sha256: ${verdict.sha256.slice(0, 12)}...).`);
    }
    return {
      serverName: this.serverName,
      resolvedPath: verdict.resolvedPath,
      args: this.config.args || [],
      configEnv: this.config.env,
      exemptEnvKeys: this.exemptEnvKeys,
      sandbox: posture.effective === "sandboxed" ? posture.sandboxBackend : null,
    };
  }

  private onServerNotification(method: string): void {
    if (method === "notifications/tools/list_changed") {
      logger.info(`[mcp:${this.serverName}] Server reports its tool list changed; the new list loads on the next reconnect.`);
    } else {
      logger.debug(`[mcp:${this.serverName}] Notification ${method}`);
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (!this.session) return { content: `MCP tool error: MCP server ${this.serverName} not connected`, isError: true };
    return this.session.callTool(name, args);
  }

  getTools(): MCPTool[] {
    return this.tools;
  }
  get sourceFingerprint(): string { return mcpRuntimeSourceFingerprint(this.serverName, this.trustConfig, this.config); }

  disconnect(): void {
    this.session?.close(new Error("Disconnecting"));
    this.transport?.close();
    this.initializationComplete = false;
    forgetMcpServerTools(this.serverName);
  }

  get connected(): boolean {
    return this.transport?.running ?? false;
  }
}
