/**
 * MCP Client — connects to Model Context Protocol servers.
 *
 * Each MCP server is a subprocess (stdio transport) or a remote address (a
 * `url` entry, reached over Streamable HTTP or the older HTTP+SSE) that exposes tools, resources,
 * and prompts via JSON-RPC 2.0. This file holds the manager
 * (singleton + config + lifecycle); the connection-per-server logic and
 * placeholder/secret expansion live in src/mcp-client/.
 *
 * Config lives at ~/.lax/mcp.json:
 * {
 *   "servers": {
 *     "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "..." } },
 *     "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/user/docs"] },
 *     "docs": { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${secret:DOCS_TOKEN}" }, "origin": "operator" }
 *   }
 * }
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { getMcpSandboxBackend, MCPConnection } from "./connection.js";
import { expandPlaceholdersDeep } from "./placeholders.js";
import { isRemoteMcpServer, type MCPConfig, type MCPRemoteServerConfig, type MCPServerConfig, type MCPStdioServerConfig } from "./types.js";
import { cancelMcpSignIn, type McpSignInStatus, mcpSignInStatus, pasteMcpSignIn, signOutMcpServer, startMcpSignIn } from "./oauth-login.js";
import { isMcpTrustedLocally, revokeMcpLocalTrust, setMcpLocalTrust } from "./local-trust.js";
import { mcpToolName } from "./tool-facts.js";
import { clearMcpToolPin, mcpToolReviewAwaitsUser } from "./tool-pin.js";
import { type MCPConnectFailure, mcpConnectFailure, mcpConnectFailureText, mcpServerStatus, type MCPServerStatus } from "./server-status.js";
import { storedMcpServerProblem } from "./remote-config.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
import { getToolTimeout } from "../tool-execution/tool-timeout.js";
import { privateRequestOf, withoutInternalArgs } from "../tool-execution/internal-args.js";

const logger = createLogger("mcp-client");

// Servers whose tools we'd unconditionally drop after connecting. Mirror of
// the post-connect filter in src/server/bootstrap-tools.ts — keep them in
// sync. Skipping at connect time saves the subprocess spawn cost (12s on
// boot for the filesystem server) rather than paying it and throwing away
// the result.
const REDUNDANT_MCP_SERVERS = new Set<string>(["filesystem"]);

export interface MCPExecutionCapability {
  sandboxSupported: boolean;
  sandboxBackend: "seatbelt" | "bwrap" | null;
  trustedOnly: boolean;
}

export { expandPlaceholders, setSecretDestinationCheck, setSecretLookup } from "./placeholders.js";
/** Whether a tool is another Agent X's (a peer's): the loop gate's lookup (tool-execution/peer-loop-gate.ts). */
export { isPeerMcpTool } from "./tool-facts.js";

/**
 * What changed the agent's MCP tools: `server-relist`, a connected server
 * re-listing its own tools (it decides how often); `local`, a reload, a
 * config change, the user accepting a review, or local-only mode.
 */
export type MCPToolsChangedCause = "server-relist" | "local";

export class MCPManager {
  private static instance: MCPManager | null = null;
  private connections = new Map<string, MCPConnection>();
  // Why each remote server's last connect failed, for its Settings row.
  private remoteConnectErrors = new Map<string, MCPConnectFailure>();
  private configPath: string;
  private dataDir: string;

  private constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.configPath = join(dataDir, "mcp.json");
  }

  static getInstance(dataDir?: string): MCPManager {
    if (!MCPManager.instance) {
      MCPManager.instance = new MCPManager(dataDir || getLaxDir());
    }
    return MCPManager.instance;
  }

  /**
   * Load config and connect to all enabled servers.
   *
   * Servers whose config references a `${secret:NAME}` placeholder that
   * doesn't resolve are SKIPPED (with INFO log) — not warnings. Missing
   * tokens are an expected state on a fresh install or before the user
   * configures the relevant integration; spamming WARN noise on every boot
   * trains operators to ignore real warnings.
   *
   * One pass over the config runs at a time. Asked for while one is running,
   * that pass ends at the server it is on and one more follows it, however
   * many asked, reading the config fresh. Everyone who asked is answered when
   * the last pass is done.
   */
  connectAll(): Promise<void> {
    if (this.connecting) this.connectAgain = true;
    else this.connecting = this.connectUntilSettled();
    return this.connecting;
  }
  /** The passes in progress, until no more are asked for. */
  private connecting: Promise<void> | null = null;
  /** A pass was asked for while one was running. */
  private connectAgain = false;

  private async connectUntilSettled(): Promise<void> {
    try {
      do {
        this.connectAgain = false;
        try {
          await this.connectConfigured();
        } catch (e) {
          // Only the newest config's failure is the callers'.
          if (!this.connectAgain) throw e;
          logger.warn(`[mcp] connecting stopped, starting over from the changed config: ${(e as Error).message}`);
        }
      } while (this.connectAgain);
    } finally {
      this.connecting = null;
    }
  }

  /** One pass: connects each enabled server that is not connected, until a newer pass is asked for. */
  private async connectConfigured(): Promise<void> {
    if (isLocalOnlyMode()) { this.disconnectAll(); return; }
    const config = this.loadConfig();
    for (const [name, raw] of Object.entries(config.servers)) {
      if (this.connectAgain) return;
      // An entry no adder would have written (both command and url, neither,
      // or a remote address the add rules refuse) is never connected; its
      // Settings row says why.
      const problem = storedMcpServerProblem(raw);
      if (problem !== null) {
        if (!raw?.disabled) logger.warn(`[mcp] Not connecting "${name}": ${problem}`);
        continue;
      }
      if (raw.disabled) continue;
      // Skip servers whose tools we'd unconditionally filter as redundant.
      // The MCP filesystem server emits read/write/edit/list tools that
      // duplicate native `read`/`write`/`edit`/`bash` with worse safety
      // posture (no SecurityLayer integration, default-deny in
      // tool-policy). Connecting just to drop all 14 tools costs ~12s of
      // subprocess spawn on every boot. Skip the connection entirely.
      if (REDUNDANT_MCP_SERVERS.has(name)) {
        logger.info(`[mcp] Skipping "${name}" — tools duplicate native equivalents (see bootstrap-tools.ts filter)`);
        continue;
      }
      if (this.connections.has(name) && this.connections.get(name)!.connected) continue;

      // Expand ${HOME}/${secret:...}/etc. before spawning. If a server
      // requires a secret that isn't in the vault, skip it cleanly.
      const expanded = expandPlaceholdersDeep(raw);
      if (expanded.missing.length > 0) {
        logger.info(
          `[mcp] Skipping "${name}" — missing secret(s): ${expanded.missing.join(", ")}. ` +
          `Add it in the secrets UI to enable.`,
        );
        continue;
      }

      let conn: MCPConnection | null = null;
      try {
        conn = this.newConnection(name, raw, expanded);
        // A listing judged again while connected changes what the agent sees.
        conn.onToolListChanged = () => this.onToolsChanged?.("server-relist");
        // One that changed what waits for review changes the server's Settings row.
        conn.onToolReviewChanged = () => this.onServersChanged?.();
        this.connections.set(name, conn);
        await conn.connect();
        // Disconnected while it was connecting (a reload, a removal): it can still have come up since.
        if (this.connections.get(name) !== conn) { conn.disconnect(); continue; }
        this.remoteConnectErrors.delete(name);
      } catch (e) {
        conn?.disconnect();
        if (conn && this.connections.get(name) !== conn) {
          logger.info(`[mcp] Stopped connecting to ${name}: it was disconnected meanwhile`);
          continue;
        }
        this.connections.delete(name);
        const failure = mcpConnectFailure(name, e);
        if (isRemoteMcpServer(raw)) this.remoteConnectErrors.set(name, failure);
        logger.warn(`[mcp] Failed to connect to ${name}: ${mcpConnectFailureText(failure)}`);
      }
    }
  }

  /**
   * The connection for one entry. A remote one goes as stored: its header
   * secrets resolve at each send, only where the user approved them
   * (remote-transport-base.ts), so no expanded copy is kept. A local one runs with
   * its placeholders expanded.
   */
  private newConnection(name: string, raw: MCPServerConfig, expanded: { config: MCPServerConfig; secretEnvKeys: string[] }): MCPConnection {
    if (isRemoteMcpServer(raw)) return new MCPConnection(name, raw, [], false, raw, this.dataDir);
    const locallyTrusted = isMcpTrustedLocally(this.dataDir, name, raw);
    return new MCPConnection(name, expanded.config as MCPStdioServerConfig, expanded.secretEnvKeys, locallyTrusted, raw, this.dataDir);
  }

  /**
   * Disconnect everything, then reconnect from the (re-read) config file.
   * Used by the file watcher when ~/.lax/mcp.json changes — no server
   * restart required to pick up new servers, removed servers, or token
   * additions in the vault. Safe to call repeatedly, and while another is
   * connecting: that one's handshake is cut off, and both end, and tell of the
   * tools, once the newest config's servers are connected (connectAll).
   */
  async reload(): Promise<void> {
    this.disconnectAll();
    await this.connectAll();
    this.onToolsChanged?.("local");
  }

  private fileWatcher: FSWatcher | null = null;

  /**
   * Start watching the config file. On change, debounce briefly (the editor
   * fires multiple events on a single save) then call reload().
   */
  startConfigWatcher(): void {
    if (this.fileWatcher) return;
    if (!existsSync(this.configPath)) return;
    let pending: ReturnType<typeof setTimeout> | null = null;
    try {
      this.fileWatcher = fsWatch(this.configPath, () => {
        if (pending) clearTimeout(pending);
        pending = setTimeout(() => {
          pending = null;
          logger.info("[mcp] config changed — reloading");
          this.reload().catch(e => logger.warn(`[mcp] reload failed: ${(e as Error).message}`));
        }, 250);
      });
    } catch (e) {
      logger.warn(`[mcp] config watcher init failed: ${(e as Error).message}`);
    }
  }

  stopConfigWatcher(): void {
    if (this.fileWatcher) {
      try { this.fileWatcher.close(); } catch {}
      this.fileWatcher = null;
    }
  }

  /**
   * Every connected server's offered tools as agent tools, as the model is
   * handed them (MCPConnection.offeredTool: a remote server's description
   * wrapped as external content, with its schema's text, and its schema
   * holding structure only). `mcpSearchHint` is the plain start of the
   * description, which tool_search only matches against and never shows.
   */
  getAllTools(): Array<ToolDefinition & { mcpServerName: string; mcpSourceFingerprint: string; mcpSearchHint: string }> {
    const tools: Array<ToolDefinition & { mcpServerName: string; mcpSourceFingerprint: string; mcpSearchHint: string }> = [];
    for (const [serverName, conn] of this.connections) {
      if (!conn.connected) continue;
      for (const mcpTool of conn.getTools()) {
        const toolName = mcpToolName(serverName, mcpTool.name);
        const offered = conn.offeredTool(mcpTool);
        const plain = typeof mcpTool.description === "string" && mcpTool.description ? mcpTool.description : mcpTool.name;
        tools.push({
          name: toolName,
          mcpServerName: serverName,
          mcpSourceFingerprint: conn.sourceFingerprint,
          mcpSearchHint: `[MCP:${serverName}] ${plain}`.slice(0, 80),
          description: `[MCP:${serverName}] ${offered.description}`,
          parameters: offered.parameters,
          async execute(args: Record<string, unknown>): Promise<ToolResult> {
            // A call the server reports progress on waits past the request timeout, but never past the tool's own.
            // The server is sent the model's arguments only: a stamp is this machine's channel to the tool and never leaves it.
            return conn.callTool(mcpTool.name, withoutInternalArgs(args), { maxWaitMs: getToolTimeout(toolName), privateRequest: privateRequestOf(args) });
          },
        });
      }
    }
    return tools;
  }
  /** Get list of connected server names. */
  listServers(): Array<{ name: string; connected: boolean; toolCount: number }> {
    const result: Array<{ name: string; connected: boolean; toolCount: number }> = [];
    for (const [name, conn] of this.connections) {
      result.push({ name, connected: conn.connected, toolCount: conn.getTools().length });
    }
    return result;
  }

  /**
   * Full view for the settings UI: every server in the config file (not just
   * the connected ones `listServers` returns) merged with live connection
   * state and unresolved-secret info. `env` and `headers` values that are
   * literal inlined strings are masked — only `${...}` placeholder references
   * pass through — so a token someone inlined against advice never lands in
   * the DOM. The row itself is built in server-status.ts.
   */
  getServers(): MCPServerStatus[] {
    const config = this.loadConfig();
    return Object.entries(config.servers).map(([name, raw]) =>
      mcpServerStatus(name, raw, this.connections.get(name), this.dataDir, REDUNDANT_MCP_SERVERS.has(name), this.remoteConnectErrors.get(name)));
  }

  getExecutionCapability(): MCPExecutionCapability {
    const backend = getMcpSandboxBackend();
    return { sandboxSupported: backend !== null, sandboxBackend: backend, trustedOnly: backend === null };
  }

  setServerLocalTrust(name: string, approved: boolean): boolean {
    const server = this.loadConfig().servers[name];
    if (!server || storedMcpServerProblem(server) !== null || isRemoteMcpServer(server) || server.executionMode !== "trusted") return false;
    setMcpLocalTrust(this.dataDir, name, server, approved);
    return true;
  }

  /** Flip a server's `disabled` flag in the config file. Caller reloads to apply. */
  setServerDisabled(name: string, disabled: boolean): boolean {
    const config = this.loadConfig();
    const server = config.servers[name];
    if (!server) return false;
    server.disabled = disabled;
    writeFileSync(this.configPath, JSON.stringify(config, null, 2), "utf-8");
    return true;
  }

  /**
   * One-off connection probe for the UI's "Test" button. Spawns the server in
   * a throwaway connection, reports the tool count, and tears it down — works
   * even on a disabled server, so the user can verify config before enabling.
   */
  async testServer(name: string): Promise<{ ok: boolean; toolCount?: number; tools?: string[]; error?: string; missingSecrets?: string[] }> {
    const config = this.loadConfig();
    const raw = config.servers[name];
    if (!raw) return { ok: false, error: `Server "${name}" not found` };
    if (REDUNDANT_MCP_SERVERS.has(name)) return { ok: false, error: `"${name}" is skipped — its tools duplicate native read/write/edit` };
    const problem = storedMcpServerProblem(raw);
    if (problem !== null) return { ok: false, error: problem };
    const expanded = expandPlaceholdersDeep(raw);
    if (expanded.missing.length > 0) return { ok: false, missingSecrets: expanded.missing, error: `Missing secret(s): ${expanded.missing.join(", ")}` };
    const probe = this.newConnection(name, raw, expanded);
    try {
      await probe.connect({ probe: true });
      const tools = probe.getTools().map(t => t.name);
      return { ok: true, toolCount: tools.length, tools };
    } catch (e) {
      return { ok: false, error: mcpConnectFailureText(mcpConnectFailure(name, e)) };
    } finally {
      probe.disconnect();
    }
  }

  /**
   * Register a callback fired after every `reload()`, and whenever what the
   * agent may see of a server's tools changed. bootstrap-tools uses it to
   * re-sync the live `allAgentTools` array + registry from the reconnected
   * servers, so adding/removing/toggling a server (via the UI or the config
   * watcher) updates the agent's tool surface without a restart. `cause` says
   * whether a connected server's own re-listing changed it, which the server
   * can make happen as often as it likes, or something on this side did.
   */
  setOnToolsChanged(cb: (cause: MCPToolsChangedCause) => void): void {
    this.onToolsChanged = cb;
  }
  private onToolsChanged: ((cause: MCPToolsChangedCause) => void) | null = null;

  /**
   * Register a callback fired when a server's row changed on its own (a
   * connected server re-listed its tools and what waits for review changed),
   * with no route to tell open Settings tabs. bootstrap-tools broadcasts
   * settings_changed { mcpServers: true } from it.
   */
  setOnServersChanged(cb: () => void): void {
    this.onServersChanged = cb;
  }
  private onServersChanged: (() => void) | null = null;

  /** Disconnect all servers. */
  disconnectAll(): void {
    for (const conn of this.connections.values()) {
      conn.disconnect();
    }
    this.connections.clear();
  }
  suspendForLocalOnly(): void { this.disconnectAll(); this.onToolsChanged?.("local"); }

  /** Disconnect a specific server. */
  disconnect(serverName: string): void {
    const conn = this.connections.get(serverName);
    if (conn) {
      conn.disconnect();
      this.connections.delete(serverName);
    }
  }

  /** Load or create the MCP config file. */
  private loadConfig(): MCPConfig {
    if (existsSync(this.configPath)) {
      try {
        return JSON.parse(readFileSync(this.configPath, "utf-8"));
      } catch {
        return { servers: {} };
      }
    }
    // Default template. Servers ship `disabled: true` — flip the flag and
    // make sure the referenced secret exists in the vault to enable.
    // Placeholders `${HOME}` and `${secret:NAME}` resolve at load time so the
    // file holds no secret value (each stays in the vault) and no home path.
    //
    // No `filesystem` entry: it's in REDUNDANT_MCP_SERVERS (never spawned —
    // native read/write/edit cover it), so seeding it would only show a
    // permanently-inert server in the settings UI. The skip guard still
    // catches it if a user adds one manually.
    const defaultConfig: MCPConfig = {
      servers: {
        "github": {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}" },
          disabled: true,
          executionMode: "sandboxed",
        },
        "postgres": {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-postgres", "${secret:POSTGRES_URL}"],
          disabled: true,
          executionMode: "sandboxed",
        },
      },
    };
    try {
      mkdirSync(getLaxDir(), { recursive: true });
      writeFileSync(this.configPath, JSON.stringify(defaultConfig, null, 2), "utf-8");
    } catch {}
    return defaultConfig;
  }

  /** Save a new server config entry. One saved over a remote entry with another address forgets the old address's sign-in. */
  addServer(name: string, config: MCPServerConfig): void {
    const current = this.loadConfig();
    const before = current.servers[name];
    current.servers[name] = config;
    writeFileSync(this.configPath, JSON.stringify(current, null, 2), "utf-8");
    this.forgetUnusedSignIn(name, before, current);
  }

  /**
   * The entry `name` was `before` and is now what `config` holds (or gone).
   * When it no longer names that remote address, a sign-in to it in flight
   * ends, and the sign-in kept for that address is forgotten once no entry
   * uses it, since no row could sign out of it any more.
   */
  private forgetUnusedSignIn(name: string, before: MCPServerConfig | undefined, config: MCPConfig): void {
    if (!before || !isRemoteMcpServer(before)) return;
    const uses = (s: MCPServerConfig | undefined): boolean => !!s && isRemoteMcpServer(s) && s.url === before.url;
    if (uses(config.servers[name])) return;
    if (Object.values(config.servers).some(uses)) cancelMcpSignIn(name);
    else signOutMcpServer(name, before);
  }

  /** The remote entry `name`, when it is one that can be used. */
  private remoteEntry(name: string): MCPRemoteServerConfig | null {
    const raw = this.loadConfig().servers[name];
    return raw && storedMcpServerProblem(raw) === null && isRemoteMcpServer(raw) ? raw : null;
  }

  /**
   * The user pressed Sign in on a remote server's row (an operator-only
   * route, mcp-sign-in.ts): the address their browser opens. When the sign-in
   * finishes, the server is reconnected with it (oauth-login.ts).
   */
  async startSignIn(name: string): Promise<{ authUrl: string; mode: "browser" | "paste" } | { status: number; error: string }> {
    const entry = this.remoteEntry(name);
    if (!entry) return { status: 404, error: `No remote server named "${name}"` };
    const started = await startMcpSignIn(name, entry, { onSignedIn: () => this.reconnect(name) });
    return "error" in started ? { status: 400, error: started.error } : started;
  }

  /** The user pasted the address their browser was sent back to. */
  pasteSignIn(name: string, pasted: string): Promise<{ ok: true } | { error: string }> {
    return pasteMcpSignIn(name, pasted, { onSignedIn: () => this.reconnect(name) });
  }

  signInStatus(name: string): McpSignInStatus | null { return mcpSignInStatus(name); }

  /** The user signed out of a remote server: its tokens are forgotten and it reconnects without them. */
  async signOut(name: string): Promise<"signed-out" | "not-found"> {
    const entry = this.remoteEntry(name);
    if (!entry) return "not-found";
    signOutMcpServer(name, entry);
    await this.reconnect(name);
    return "signed-out";
  }

  /** Connects one server again from its entry, telling the agent's tool list and open Settings tabs. */
  private async reconnect(name: string): Promise<void> {
    this.disconnect(name);
    this.remoteConnectErrors.delete(name);
    await this.connectAll();
    this.onToolsChanged?.("local");
    this.onServersChanged?.();
  }

  /** Remove a server config entry. */
  removeServer(name: string): void {
    const current = this.loadConfig();
    const before = current.servers[name];
    delete current.servers[name];
    writeFileSync(this.configPath, JSON.stringify(current, null, 2), "utf-8");
    this.forgetUnusedSignIn(name, before, current);
    revokeMcpLocalTrust(this.dataDir, name);
    clearMcpToolPin(this.dataDir, name);
    this.remoteConnectErrors.delete(name);
    this.disconnect(name);
  }

  /**
   * The user accepted a remote server's changed tools in Settings. `listing`
   * names the listing they reviewed (its row's toolReview.listing); when the
   * server has changed it again since, nothing is accepted and the row shows
   * the new review. The caller is the operator-only route.
   */
  acceptServerTools(name: string, listing: string): "accepted" | "not-found" | "stale" {
    const conn = this.connections.get(name);
    const review = conn?.connected ? conn.toolReview : null;
    // Tools held as never offered are never accepted, so they alone leave nothing to accept.
    if (!conn || !review || !mcpToolReviewAwaitsUser(review)) return "not-found";
    if (review.listing !== listing) return "stale";
    conn.acceptListedTools();
    this.onToolsChanged?.("local");
    return "accepted";
  }
}
