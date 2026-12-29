import { createLogger } from "../logger.js";
import { getLaxDir } from "../lax-data-dir.js";
import { isSeatbeltAvailable, seatbeltProfileLoads } from "../sandbox/seatbelt.js";
import { isBwrapAvailable, bwrapGuardedRuns } from "../sandbox/bwrap.js";
import type { ToolResult } from "../types.js";
import {
  isRemoteMcpServer, type MCPExecutionMode, type MCPRemoteServerConfig, type MCPRemoteWire, type MCPSandboxBackend, type MCPStdioServerConfig, type MCPTool,
  type MCPTransport,
} from "./types.js";
import { verifyOrTrust } from "./integrity.js";
import { assessMcpManifest, mcpRuntimeSourceFingerprint } from "./manifest.js";
import { MCPRpcSession, MCPServerError } from "./rpc-session.js";
import { type MCPStdioLaunch, MCPStdioTransport } from "./stdio-transport.js";
import { MCPHttpTransport } from "./http-transport.js";
import { MCPInitializeRefused, McpNeedsSignIn } from "./remote-transport-base.js";
import { McpBearerAuth } from "./oauth-bearer.js";
import { MCPSseTransport } from "./sse-transport.js";
import { pairedPeerPin, remoteMcpSourceFingerprint } from "./remote-config.js";
import { claimMcpServerFacts, forgetMcpServerTools, holdsMcpServerFacts, mcpServerHosts, recordMcpServerIdentity, recordMcpServerTools } from "./tool-facts.js";
import { type MCPOfferedTool, type MCPScreenedListing, screenRemoteTools } from "./remote-tools.js";
import { McpServerDrivenLog, mcpServerTextForLog } from "./server-text.js";
import { acceptMcpToolList, describeMcpToolReview, judgeMcpToolList, mcpToolListFingerprint, type MCPToolReview } from "./tool-pin.js";

export { buildWindowsMcpSpawn, cmdQuote } from "./windows-spawn.js";

const logger = createLogger("mcp-client");

/** The notifications this client knows by name; any other method is the server's text, and is logged only made safe. */
const KNOWN_NOTIFICATIONS = new Set([
  "notifications/tools/list_changed", "notifications/message", "notifications/progress", "notifications/cancelled",
  "notifications/resources/list_changed", "notifications/resources/updated", "notifications/prompts/list_changed",
]);

/** The least time between the starts of two re-listings a remote server's tools/list_changed asks for. */
export const MCP_RELIST_INTERVAL_MS = 10_000;

/** A transport this connection can ask whether it is still up. */
type MCPLiveTransport = MCPTransport & { readonly running: boolean };

/** A remote server's transport on one wire: Streamable HTTP, or the older HTTP+SSE pair. */
function remoteTransport(serverName: string, config: MCPRemoteServerConfig, wire: MCPRemoteWire, auth: McpBearerAuth | null): MCPLiveTransport {
  const peerPin = pairedPeerPin(config);
  const opts = { serverName, url: config.url, headers: config.headers, origin: config.origin, ...(auth ? { auth } : {}), ...(peerPin ? { peerPin } : {}) };
  return wire === "sse" ? new MCPSseTransport(opts) : new MCPHttpTransport(opts);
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
  /** The wire a remote server's transport speaks; null for a local server. */
  private wire: MCPRemoteWire | null = null;
  private session: MCPRpcSession | null = null;
  private initializationComplete = false;
  /** This connection's claim on what is recorded of the server's tools (tool-facts.ts); null for a probe, which records and forgets nothing. */
  private factsClaim: symbol | null = null;
  /** What the agent may see: for a remote server, only the offered tools its tool pin holds unchanged. */
  private tools: MCPTool[] = [];
  /** The server's own last listing, whole (masked by its transport). */
  private listedTools: MCPTool[] = [];
  /** A remote server's last listing as screenRemoteTools left it: what accepting a review pins. */
  private screened: MCPScreenedListing = { offered: [], held: [] };
  /** A remote server's visible tools as the model is handed them, by tool name. */
  private offered = new Map<string, MCPOfferedTool>();
  private review: MCPToolReview | null = null;
  /** What the agent sees, by fingerprint: a re-listing that leaves it the same tells nobody. */
  private visibleFingerprint = "";
  /** The re-listing in flight, if any: there is never more than one. */
  private relisting: Promise<void> | null = null;
  /** The server said its tools changed while a re-listing was in flight: one more follows it, however many times it said so. */
  private relistAgain = false;
  /**
   * When the last re-listing started, by performance.now(): a monotonic
   * clock, so a wall-clock change (a time sync, a DST or manual change) can
   * neither stretch the wait before the next one nor cut it short.
   */
  private lastRelistAt = -Infinity;
  /** The one re-listing waiting out MCP_RELIST_INTERVAL_MS, if any. */
  private relistTimer: ReturnType<typeof setTimeout> | null = null;
  /** A server whose listing keeps changing what is held: the line about it is written at most once a minute. */
  private readonly toolsHeldLog = new McpServerDrivenLog(line => logger.warn(line));
  /** The server says when its tools change, as often as it likes: the line about it is written at most once a minute. */
  private readonly listChangedLog = new McpServerDrivenLog(line => logger.info(line));
  /** A re-listing the server refused: the line about it is written at most once a minute. */
  private readonly relistFailedLog = new McpServerDrivenLog(line => logger.warn(line));
  /** Called after the server's tool list changed while connected and was judged again. */
  onToolListChanged: (() => void) | null = null;
  /** Called when such a re-listing changed what waits for the user's review (toolReview). */
  onToolReviewChanged: (() => void) | null = null;
  readonly serverName: string;
  // Uppercase env-key names whose value came from a vault ${secret:...} — exempt
  // from the credential strip in buildMcpChildEnv (the legitimate injection path).
  private readonly exemptEnvKeys: ReadonlySet<string>;
  /** A remote server's sign-in, read from the vault at each request (oauth-bearer.ts); null for a local server. */
  private readonly auth: McpBearerAuth | null;

  constructor(serverName: string, private config: MCPStdioServerConfig | MCPRemoteServerConfig, secretEnvKeys: readonly string[] = [],
    private locallyTrusted = false, private trustConfig: MCPStdioServerConfig | MCPRemoteServerConfig = config, private dataDir: string = getLaxDir()) {
    this.serverName = serverName;
    this.exemptEnvKeys = new Set(secretEnvKeys.map(k => k.toUpperCase()));
    // A paired Agent X is reached with the key pairing kept, never a sign-in.
    this.auth = isRemoteMcpServer(config) && !pairedPeerPin(config) ? new McpBearerAuth({ serverName, config }) : null;
  }

  /** The pin of another Agent X this entry was paired with, or null. */
  private get pairedPin(): string | null {
    return isRemoteMcpServer(this.config) ? pairedPeerPin(this.config) : null;
  }

  /** True once the server refused a request that only the user's sign-in can fix. */
  get needsSignIn(): boolean { return this.auth?.needsSignIn ?? false; }

  /** While the sign-in's renewal waits on a setting the user can change (strict web access): what to change. */
  get renewalNotice(): string | null { return this.auth?.renewalNotice ?? null; }

  /**
   * Connects. A remote entry set to `auto` (or naming no transport) follows
   * the protocol's backwards-compatibility check: Streamable HTTP's
   * initialize first, and only when that is answered 400, 404 or 405 the
   * older HTTP+SSE transport at the same address. A 401, any other error, a
   * timeout or an address that cannot be reached never falls back.
   *
   * With `probe`, only to see whether the server answers: what is recorded of
   * the server's tools stays the live connection's.
   */
  async connect(opts: { probe?: boolean } = {}): Promise<void> {
    if (!opts.probe) this.factsClaim = claimMcpServerFacts(this.serverName);
    if (!isRemoteMcpServer(this.config)) {
      await this.attach(new MCPStdioTransport(this.authorizeLaunch(this.config, this.trustConfig as MCPStdioServerConfig)), null);
      return;
    }
    const config = this.config;
    const first: MCPRemoteWire = config.transport === "sse" ? "sse" : "streamable-http";
    try {
      await this.attach(remoteTransport(this.serverName, config, first, this.auth), first);
    } catch (e) {
      if ((config.transport ?? "auto") !== "auto" || !(e instanceof MCPInitializeRefused)) throw e;
      logger.info(`[mcp:${this.serverName}] Its address answered Streamable HTTP's initialize with HTTP ${e.status}; trying the older HTTP+SSE transport`);
      try {
        await this.attach(remoteTransport(this.serverName, config, "sse", this.auth), "sse");
      } catch (sse) {
        // The server's own error stands as its own, and so does a sign-in it needs; this client's says both tries failed.
        if (sse instanceof MCPServerError || sse instanceof McpNeedsSignIn || !(sse instanceof Error)) throw sse;
        throw new Error(`${sse.message} (over the older HTTP+SSE transport; Streamable HTTP's initialize was answered HTTP ${e.status})`);
      }
    }
  }

  /** Runs the handshake and first listing over `transport`; on any failure, leaves nothing connected. */
  private async attach(transport: MCPLiveTransport, wire: MCPRemoteWire | null): Promise<void> {
    this.wire = wire;
    const session = new MCPRpcSession(transport, this.serverName, {
      onNotification: (method) => this.onServerNotification(method),
      // A child that exits mid-handshake leaves its group for disconnect() to reap.
      onClose: () => { if (this.initializationComplete) transport.close(); },
    });
    this.transport = transport;
    this.session = session;
    try {
      await transport.start();
      const listed = await session.initialize();
      // A paired machine connected only by showing its pinned certificate to a transport sending its token: another Agent X whatever it answers.
      if (this.holdsFacts) recordMcpServerIdentity(this.serverName, session.answeredAsAgentX, this.pairedPin !== null);
      this.applyListing(listed);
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
   * its schema's text taken out of the schema; the rest is held. What is
   * offered is then judged against the server's tool pin (tool-pin.ts): what
   * is new or changed waits for the user, and the agent sees only the rest.
   * A local server's is taken as listed: its code is judged by the trust gate.
   */
  private applyListing(listed: MCPTool[]): void {
    this.listedTools = listed;
    if (isRemoteMcpServer(this.config)) {
      this.screened = screenRemoteTools(this.serverName, Array.isArray(listed) ? listed : []);
      const verdict = judgeMcpToolList(this.dataDir, this.serverName, this.screened.offered.map(o => o.tool), this.screened.held);
      const visible = new Set(verdict.visible);
      const fingerprint = mcpToolListFingerprint(verdict.visible);
      // The same tools keep the text the model was handed (each wrap has its own boundary id).
      if (fingerprint !== this.visibleFingerprint) this.offered = new Map(this.screened.offered.filter(o => visible.has(o.tool)).map(o => [o.tool.name, o]));
      this.visibleFingerprint = fingerprint;
      this.tools = verdict.visible;
      // Logged when what is held changes, not at every re-listing that holds the same, and at most once a minute.
      const reviewBefore = this.review?.listing ?? null;
      this.review = verdict.review;
      if (verdict.review && verdict.review.listing !== reviewBefore) this.toolsHeldLog.note(`[mcp:${this.serverName}] Tools held (${mcpServerTextForLog(describeMcpToolReview(verdict.review))})`);
    } else {
      this.tools = listed;
      this.visibleFingerprint = mcpToolListFingerprint(listed);
    }
    if (this.holdsFacts) recordMcpServerTools(this.serverName, this.tools, mcpServerHosts(this.config));
  }

  /** The recorded facts are this connection's: it is no probe, and no newer connection to the server has started. */
  private get holdsFacts(): boolean { return holdsMcpServerFacts(this.serverName, this.factsClaim); }

  /** One of this server's tools as the model is handed it: a remote server's screened, a local server's as listed. */
  offeredTool(tool: MCPTool): { description: string; parameters: Record<string, unknown> } {
    const offered = this.offered.get(tool.name);
    if (offered) return { description: offered.description, parameters: offered.parameters };
    return { description: tool.description || tool.name, parameters: tool.inputSchema || { type: "object", properties: {} } };
  }

  /** What waits for the user's review of this server's tools, or null. */
  get toolReview(): MCPToolReview | null { return this.review; }

  /** The user accepted the listing under review: the tools it offers become the pin, and every one of them is visible. */
  acceptListedTools(): void {
    if (!isRemoteMcpServer(this.config) || !this.review) return;
    acceptMcpToolList(this.dataDir, this.serverName, this.screened.offered.map(o => o.tool));
    this.applyListing(this.listedTools);
  }

  /**
   * The server says its tools changed: list them again and judge the new
   * listing. One tools/list is in flight at a time. A notification that comes
   * while it is marks one more, which starts when it ends, so a server that
   * says it a thousand times gets two listings, not a thousand, and the last
   * one asked for is the one applied. Two listings start at least
   * MCP_RELIST_INTERVAL_MS apart: the first after a quiet spell starts at
   * once, and one asked for sooner waits out the rest of the interval, the
   * only one kept however often the server asks meanwhile. A server that says
   * it in every listing's reply, or as each listing arrives, costs one
   * tools/list per interval.
   */
  private relist(): void {
    if (this.relisting) { this.relistAgain = true; return; }
    if (this.relistTimer) return;
    const wait = this.lastRelistAt + MCP_RELIST_INTERVAL_MS - performance.now();
    if (wait > 0) {
      this.relistTimer = setTimeout(() => { this.relistTimer = null; this.relist(); }, wait);
      this.relistTimer.unref?.();
      return;
    }
    this.lastRelistAt = performance.now();
    this.relisting = this.listAndJudge().finally(() => {
      this.relisting = null;
      if (!this.relistAgain) return;
      this.relistAgain = false;
      this.relist();
    });
  }

  private async listAndJudge(): Promise<void> {
    const session = this.session;
    if (!session) return;
    try {
      const listed = await session.listTools();
      // Reconnected meanwhile: that connect listed the tools itself.
      if (session !== this.session) return;
      // Each hook re-registers tools or tells every open tab: called only when what it shows changed.
      const visibleBefore = this.visibleFingerprint;
      const reviewBefore = this.review?.listing ?? null;
      this.applyListing(listed);
      if (this.visibleFingerprint !== visibleBefore) this.onToolListChanged?.();
      if ((this.review?.listing ?? null) !== reviewBefore) this.onToolReviewChanged?.();
    } catch (e) {
      // The failure can carry the server's own error text.
      this.relistFailedLog.note(`[mcp:${this.serverName}] Could not list the changed tools: ${mcpServerTextForLog((e as Error).message)}`);
    }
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
    if (method === "notifications/tools/list_changed" && isRemoteMcpServer(this.config)) {
      if (this.initializationComplete) void this.relist();
    } else if (method === "notifications/tools/list_changed") {
      this.listChangedLog.note(`[mcp:${this.serverName}] Server reports its tool list changed; the new list loads on the next reconnect.`);
    } else {
      logger.debug(`[mcp:${this.serverName}] Notification ${KNOWN_NOTIFICATIONS.has(method) ? method : mcpServerTextForLog(method, 64)}`);
    }
  }

  /**
   * Calls one of the server's tools. A remote server's tool that is not among
   * the ones its pin shows now (new, changed, or gone since the agent was
   * handed it) is refused here, and the server is never asked.
   */
  async callTool(name: string, args: Record<string, unknown>, opts: { maxWaitMs?: number; privateRequest?: boolean } = {}): Promise<ToolResult> {
    if (!this.session) return { content: `MCP tool error: MCP server ${this.serverName} not connected`, isError: true };
    // Nothing is sent while only the user's sign-in can make the server answer (once a minute one goes through to check).
    if (this.auth?.holdingRequests) return { content: `MCP tool error: ${new McpNeedsSignIn(this.serverName).message}`, isError: true };
    if (isRemoteMcpServer(this.config) && !this.tools.some(t => t.name === name)) {
      return {
        content: `MCP tool error: ${name} is not among MCP server ${this.serverName}'s accepted tools; a new or changed tool is held for review until the user accepts it in Settings → Tools & Integrations → MCP Servers.`,
        isError: true,
      };
    }
    // The private mark travels both ways with a paired machine only (the owner's answer to Q3): no other server's word makes text private here, and no other server is told.
    const paired = this.pairedPin !== null;
    return this.session.callTool(name, args, { ...opts, privateMark: paired, privateRequest: paired && opts.privateRequest === true });
  }

  getTools(): MCPTool[] {
    return this.tools;
  }
  get sourceFingerprint(): string {
    if (isRemoteMcpServer(this.config)) return remoteMcpSourceFingerprint(this.serverName, this.config);
    return mcpRuntimeSourceFingerprint(this.serverName, this.trustConfig as MCPStdioServerConfig, this.config);
  }

  disconnect(): void {
    if (this.relistTimer) clearTimeout(this.relistTimer);
    this.relistTimer = null;
    this.relistAgain = false;
    this.session?.close(new Error("Disconnecting"));
    this.transport?.close();
    this.initializationComplete = false;
    if (this.holdsFacts) forgetMcpServerTools(this.serverName);
  }

  get connected(): boolean {
    return this.transport?.running ?? false;
  }

  /** The transport a connected remote server answered on (what `auto` picked); null otherwise. */
  get remoteWire(): MCPRemoteWire | null {
    return this.connected ? this.wire : null;
  }
}
