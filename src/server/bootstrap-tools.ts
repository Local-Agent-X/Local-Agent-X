import { allTools } from "../tools.js";
import { unifiedRegistry } from "../tools/registry.js";
import { BRIDGE_PLUGIN_IDS } from "../tools/plugins.js";
import { registerPlugins } from "../tools/register-plugins.js";
import type { CronService } from "../cron/cron-service.js";
import type { SecretsStore } from "../secrets.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import type { UnifiedToolRegistry } from "../tools/registry.js";
import type { MemoryIndex } from "../memory/index.js";
import type { ToolPluginContext } from "../tools/plugin.js";
import { pluginManager } from "../plugin-system.js";
import { PluginToolSurface } from "../plugin-system/tool-surface.js";
import type { ToolPolicy } from "../tool-policy/index.js";
import { createHash } from "node:crypto";
import { McpServerDrivenLog } from "../mcp-client/server-text.js";

import { createLogger } from "../logger.js";
const logger = createLogger("server.bootstrap-tools");

export type EventCallback = (event: ServerEvent) => void;

export interface RuntimeInfo {
  provider: string;
  model: string;
}

export interface ToolBundle {
  allAgentTools: ToolDefinition[];
  bridgeTools: ToolDefinition[];
  toolRegistry: UnifiedToolRegistry;
  activeOnEventBySession: Map<string, EventCallback>;
  activeBrowserSessionIdRef: { value: string };
  /** Per-session resolved provider+model from the chat's PreparedAgentRequest.
   *  Same shape/lifetime as activeOnEventBySession — set by run-chat-turn
   *  after prepareAgentRequest, cleared in the turn's finally. Read by tools
   *  that decide subprocess provider (build_app) so they honor the chat's
   *  active CLI choice instead of the on-disk default in ~/.lax/settings.json. */
  activeRuntimeBySession: Map<string, RuntimeInfo>;
}

export async function bootstrapTools(deps: {
  secretsStore: SecretsStore;
  cronService: CronService;
  memoryIndex: MemoryIndex;
  dataDir: string;
  toolPolicy: ToolPolicy;
}): Promise<ToolBundle> {
  const activeOnEventBySession = new Map<string, EventCallback>();
  const activeRuntimeBySession = new Map<string, RuntimeInfo>();
  const activeBrowserSessionIdRef: { value: string } = { value: "default" };
  const toolRegistry: UnifiedToolRegistry = unifiedRegistry;

  const ctx: ToolPluginContext = {
    secretsStore: deps.secretsStore,
    memoryIndex: deps.memoryIndex,
    cronService: deps.cronService,
    dataDir: deps.dataDir,
    activeBrowserSessionIdRef,
    activeRuntimeBySession,
    registry: toolRegistry,
  };

  const allAgentTools: ToolDefinition[] = [];
  const outputsById = new Map<string, ToolDefinition[]>();

  // The first definition of a name is the one both dispatch paths see: the
  // registry keeps its first entry, and a name→tool map built over
  // allAgentTools (the MCP bridge) would keep the LAST, so the bridge ran a
  // different tool than chat for the same name.
  for await (const { plugin, produced, kept, duplicates } of registerPlugins(ctx)) {
    outputsById.set(plugin.id, produced);
    for (const name of duplicates) {
      logger.warn(`[tools] Duplicate tool name: "${name}" — first definition kept, plugin=${plugin.id}'s dropped`);
    }
    for (const tool of kept) {
      allAgentTools.push(tool);
      if (toolRegistry.get(tool.name)) continue;
      toolRegistry.register(tool, {
        defer: plugin.defer ?? true,
        tags: plugin.tags ?? [],
        searchHint: tool.description.slice(0, 80),
        toolClass: plugin.toolClass,
        sourceFingerprint: createHash("sha256")
          .update(`builtin-plugin:${plugin.id}\n${String(plugin.register)}`)
          .digest("hex"),
      });
    }
  }

  pluginManager.bindToolSurface(new PluginToolSurface(toolRegistry, allAgentTools, deps.toolPolicy));
  pluginManager.bindSecretAvailability(deps.secretsStore);
  await pluginManager.discoverSecretRequirements();
  const loadedPlugins = await pluginManager.loadAllEnabled();
  if (loadedPlugins.length > 0) {
    logger.info(`[plugins] Restored ${loadedPlugins.length} enabled plugin(s)`);
  }

  // bridgeTools = the same subset chat-runner has always read: core's
  // allTools plus the plugins flagged in BRIDGE_PLUGIN_IDS.
  const bridgeTools: ToolDefinition[] = [...allTools];
  for (const id of BRIDGE_PLUGIN_IDS) {
    const tools = outputsById.get(id);
    if (tools) bridgeTools.push(...tools);
  }

  try {
    const { MCPManager } = await import("../mcp-client/index.js");
    const mcpManager = MCPManager.getInstance(deps.dataDir);
    // Redundant servers (filesystem) are skipped at connect time —
    // see REDUNDANT_MCP_SERVERS in src/mcp-client.ts. Native `read`/
    // `write`/`edit`/`bash` already cover those surfaces with full
    // SecurityLayer integration, and connecting just to drop the tools
    // cost ~12s of subprocess spawn on every boot.
    // A server tool enters the live surface only once the registry took it:
    // one whose name is already a tool from another source is left out, with
    // the name in the log, rather than standing in for that tool.
    const publishMcpTool = (tool: ReturnType<typeof mcpManager.getAllTools>[number]): boolean => {
      const serverName = tool.mcpServerName;
      const taken = toolRegistry.register(tool, {
        defer: true,
        tags: ["mcp", serverName],
        searchHint: tool.mcpSearchHint,
        mcpSource: serverName,
        sourceFingerprint: tool.mcpSourceFingerprint,
      });
      if (taken) allAgentTools.push(tool);
      else logger.warn(`[mcp] ${serverName} offers "${tool.name}", which is already a tool from another source — not registered`);
      return taken;
    };
    // Re-sync the live tool surface whenever servers reconnect (UI add/remove/
    // toggle, or the config-file watcher). Without this, reload() reconnected
    // the subprocesses but the agent kept the boot-time tool list until a full
    // restart. Idempotent: drop every current MCP tool, then re-add from the
    // freshly reconnected set. A refresh a server's own re-listing caused is
    // logged at most once a minute: the server decides how often that is.
    const serverRefreshLog = new McpServerDrivenLog(line => logger.info(line));
    mcpManager.setOnToolsChanged((cause) => {
      for (const stale of toolRegistry.getMcpTools()) {
        toolRegistry.unregister(stale.name);
        const idx = allAgentTools.findIndex(t => t.name === stale.name);
        if (idx >= 0) allAgentTools.splice(idx, 1);
      }
      const live = mcpManager.getAllTools().filter(publishMcpTool).length;
      const line = `[mcp] tool surface refreshed — ${live} MCP tool(s) live`;
      if (cause === "server-relist") serverRefreshLog.note(line);
      else logger.info(line);
    });
    // A server whose changed tools now wait for review (or no longer do) updates every open Settings tab.
    mcpManager.setOnServersChanged(() => {
      void import("../chat-ws/index.js").then(({ broadcastAll }) => broadcastAll({ type: "settings_changed", settings: { mcpServers: true } }));
    });
    process.on("SIGINT", () => { mcpManager.disconnectAll(); });

    // Servers connect after the server is up, never in front of it: each is a
    // subprocess or a remote handshake, and one `npx mcp-remote` server held
    // the port closed for 7.3 s of a 9 s start on the owner's machine
    // (2026-12-02). Its tools join the live surface when it answers, the way a
    // server added in Settings does. The config watcher starts after the first
    // pass so a config change cannot reload in the middle of it.
    void mcpManager.connectAll().then(() => {
      mcpManager.startConfigWatcher();
      const added = mcpManager.getAllTools().filter(publishMcpTool).length;
      if (added > 0) logger.info(`[mcp] Added ${added} tools from MCP servers`);
    }).catch((e) => logger.warn(`[mcp] MCP client init failed: ${(e as Error).message}`));
  } catch (e) {
    logger.warn(`[mcp] MCP client init failed: ${(e as Error).message}`);
  }

  return { allAgentTools, bridgeTools, toolRegistry, activeOnEventBySession, activeBrowserSessionIdRef, activeRuntimeBySession };
}
