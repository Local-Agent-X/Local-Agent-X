import { createLogger } from "../logger.js";
import { getLaxDir } from "../lax-data-dir.js";
import { isSeatbeltAvailable, seatbeltProfileLoads } from "../sandbox/seatbelt.js";
import { isBwrapAvailable, bwrapGuardedRuns } from "../sandbox/bwrap.js";
import type { ToolResult } from "../types.js";
import {
  isRemoteMcpServer, type MCPExecutionMode, type MCPRemoteServerConfig, type MCPSandboxBackend, type MCPStdioServerConfig, type MCPTool, type MCPTransport,
} from "./types.js";
import { verifyOrTrust } from "./integrity.js";
import { assessMcpManifest, mcpRuntimeSourceFingerprint } from "./manifest.js";
import { MCPRpcSession } from "./rpc-session.js";
import { type MCPStdioLaunch, MCPStdioTransport } from "./stdio-transport.js";
import { MCPHttpTransport } from "./http-transport.js";
import { remoteMcpSourceFingerprint } from "./remote-config.js";
import { forgetMcpServerTools, recordMcpServerTools } from "./tool-facts.js";
import { type MCPOfferedTool, screenRemoteTools } from "./remote-tools.js";
import { McpServerDrivenLog, mcpServerTextForLog } from "./server-text.js";

export { buildWindowsMcpSpawn, cmdQuote } from "./windows-spawn.js";

const logger = createLogger("mcp-client");

/** The notifications this client knows by name; any other method is the server's text, and is logged only made safe. */
const KNOWN_NOTIFICATIONS = new Set([
  "notifications/tools/list_changed", "notifications/message", "notifications/progress", "notifications/cancelled",
  "notifications/resources/list_changed", "notifications/resources/updated", "notifications/prompts/list_changed",
]);

/** Why a remote entry that asks for the older HTTP+SSE transport is not connected. */
export const MCP_SSE_TRANSPORT_UNAVAILABLE =
  "SSE transport not available yet: this version connects remote MCP servers over Streamable HTTP. Set transport to streamable-http or auto if the server speaks it.";

/** A transport this connection can ask whether it is still up. */
type MCPLiveTransport = MCPTransport & { readonly running: boolean };

/**
 * The transport a remote entry asks for: `auto` is Streamable HTTP, the
 * protocol's current transport. The older HTTP+SSE pair is not in this
 * version, so an entry that names it is refused with a reason its row shows.
 */
function remoteTransport(serverName: string, config: MCPRemoteServerConfig): MCPLiveTransport {
  if (config.transport === "sse") throw new Error(MCP_SSE_TRANSPORT_UNAVAILABLE);
  return new MCPHttpTransport({ serverName, url: config.url, headers: config.headers, origin: config.origin });
}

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
 * One configured MCP server. A local one: the trust gate (signed manifest,
 * integrity pin, local approval, execution posture) that decides whether and
 * how it may run, and the stdio transport that runs it. A remote one: the
 * transport its entry asks for, with no local gate, since nothing runs here.
 * Either way, the JSON-RPC session over the transport.
 */
export class MCPConnection {
  private transport: MCPLiveTransport | null = null;
  private session: MCPRpcSession | null = null;
  private initializationComplete = false;
  /** What the agent may see: for a remote server, only what screenRemoteTools offers. */
  private tools: MCPTool[] = [];
  /** A remote server's offered tools as the model is handed them, by tool name. */
  private offered = new Map<string, MCPOfferedTool>();
  /** The server says when its tools change, as often as it likes: the line about it is written at most once a minute. */
  private readonly listChangedLog = new McpServerDrivenLog(line => logger.info(line));
  readonly serverName: string;
  // Uppercase env-key names whose value came from a vault ${secret:...} — exempt
  // from the credential strip in buildMcpChildEnv (the legitimate injection path).
  private readonly exemptEnvKeys: ReadonlySet<string>;

  constructor(serverName: string, private config: MCPStdioServerConfig | MCPRemoteServerConfig, secretEnvKeys: readonly string[] = [],
    private locallyTrusted = false, private trustConfig: MCPStdioServerConfig | MCPRemoteServerConfig = config, private dataDir: string = getLaxDir()) {
    this.serverName = serverName;
    this.exemptEnvKeys = new Set(secretEnvKeys.map(k => k.toUpperCase()));
  }

  async connect(): Promise<void> {
    const transport = isRemoteMcpServer(this.config)
      ? remoteTransport(this.serverName, this.config)
      : new MCPStdioTransport(this.authorizeLaunch(this.config, this.trustConfig as MCPStdioServerConfig));
    const session = new MCPRpcSession(transport, this.serverName, {
      onNotification: (method) => this.onServerNotification(method),
      // A child that exits mid-handshake leaves its group for disconnect() to reap.
      onClose: () => { if (this.initializationComplete) transport.close(); },
    });
    this.transport = transport;
    this.session = session;
    try {
      await transport.start();
      this.applyListing(await session.initialize());
      this.initializationComplete = true;
      logger.info(`[mcp:${this.serverName}] Connected — ${this.tools.length} tools: ${this.tools.map(t => t.name).join(", ")}`);
    } catch (e) {
      this.disconnect();
      throw e;
    }
  }

  /**
   * Takes a listing from the server. A remote server's (masked by its
   * transport) is screened (remote-tools.ts): only a tool the model can be
   * handed is offered, with its description wrapped as external content and
   * its schema's text taken out of the schema; the rest is held and logged.
   * A local server's is taken as listed: its code is judged by the trust gate.
   */
  private applyListing(listed: MCPTool[]): void {
    if (isRemoteMcpServer(this.config)) {
      const { offered, held } = screenRemoteTools(this.serverName, Array.isArray(listed) ? listed : []);
      this.offered = new Map(offered.map(o => [o.tool.name, o]));
      this.tools = offered.map(o => o.tool);
      if (held.length > 0) logger.warn(`[mcp:${this.serverName}] Tools never offered: ${held.map(h => `${h.name} (${h.reason})`).join("; ")}`);
    } else {
      this.tools = listed;
    }
    recordMcpServerTools(this.serverName, this.tools);
  }

  /** One of this server's tools as the model is handed it: a remote server's screened, a local server's as listed. */
  offeredTool(tool: MCPTool): { description: string; parameters: Record<string, unknown> } {
    const offered = this.offered.get(tool.name);
    if (offered) return { description: offered.description, parameters: offered.parameters };
    return { description: tool.description || tool.name, parameters: tool.inputSchema || { type: "object", properties: {} } };
  }

  /** The trust gate: throws unless this exact server may run, and says how it runs. */
  private authorizeLaunch(config: MCPStdioServerConfig, trustConfig: MCPStdioServerConfig): MCPStdioLaunch {
    const manifest = assessMcpManifest(this.dataDir, this.serverName, trustConfig, { recordAcceptance: true });
    if (manifest.trust === "invalid") {
      throw new Error(`MCP server "${this.serverName}" signed manifest verification failed: ${manifest.reason}.`);
    }
    const publisherTrusted = manifest.trust === "verified";
    const posture = getMcpExecutionPosture(config, this.locallyTrusted, publisherTrusted);
    if (posture.effective === "blocked") {
      throw new Error(
        `MCP server "${this.serverName}" was not started: requested execution is not authorized. ` +
        `Use guarded mode where supported, or approve this exact configuration from authenticated Settings for trusted execution.`,
      );
    }

    // Signed identities replace TOFU; fallback entries retain the local pin.
    const verdict = publisherTrusted
      ? { ok: true as const, firstTrust: false, sha256: manifest.sha256!, resolvedPath: manifest.resolvedPath! }
      : verifyOrTrust(this.serverName, config.command);
    if (!verdict.ok) {
      throw new Error(`MCP server "${this.serverName}" integrity check failed: ${verdict.reason}. ${verdict.userHint}`);
    }
    if (verdict.firstTrust) {
      logger.info(`MCP server "${this.serverName}" trusted on first connect (sha256: ${verdict.sha256.slice(0, 12)}...).`);
    }
    return {
      serverName: this.serverName,
      resolvedPath: verdict.resolvedPath,
      args: config.args || [],
      configEnv: config.env,
      exemptEnvKeys: this.exemptEnvKeys,
      sandbox: posture.effective === "sandboxed" ? posture.sandboxBackend : null,
    };
  }

  private onServerNotification(method: string): void {
    if (method === "notifications/tools/list_changed") {
      this.listChangedLog.note(`[mcp:${this.serverName}] Server reports its tool list changed; the new list loads on the next reconnect.`);
    } else {
      logger.debug(`[mcp:${this.serverName}] Notification ${KNOWN_NOTIFICATIONS.has(method) ? method : mcpServerTextForLog(method, 64)}`);
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (!this.session) return { content: `MCP tool error: MCP server ${this.serverName} not connected`, isError: true };
    return this.session.callTool(name, args);
  }

  getTools(): MCPTool[] {
    return this.tools;
  }
  get sourceFingerprint(): string {
    if (isRemoteMcpServer(this.config)) return remoteMcpSourceFingerprint(this.serverName, this.config);
    return mcpRuntimeSourceFingerprint(this.serverName, this.trustConfig as MCPStdioServerConfig, this.config);
  }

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
