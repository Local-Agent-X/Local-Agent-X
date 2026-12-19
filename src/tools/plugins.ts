import type { ToolDefinition } from "../types.js";
import type { ToolPlugin, ToolPluginContext } from "./plugin.js";
import { allTools, createHttpRequestTool, buildToolRegistry } from "../tools.js";
import { appTools } from "./app-tools/index.js";
import { issueTools } from "./issue-tools/index.js";
import { agentEscalate } from "../agents/escalate-tool.js";
import { workNoteTool } from "../agency/work-note-tool.js";
import { workAssignTool } from "../agency/work-assign-tool.js";
import { scratchCheckoutTool } from "../agency/scratch-checkout-tool.js";
import { imageTools } from "./image-tools/index.js";
import { createSecretTools } from "./secret-tools.js";
import { createBrowserTools } from "./browser-tools/index.js";
import { createAndroidTools } from "./android-tools/index.js";
import { createIosTools } from "./ios-tools/index.js";
import { createProtocolFamilyTools } from "../protocols/protocol-tool.js";
import { createCronTools } from "../cron/cron-service.js";
import { createHandlerTools } from "../agency/handler.js";
import { createAgentTools } from "../agents/tools.js";
import { createPersonalAgentTools } from "../agents/personal-tools.js";
import { createRoomTools } from "../rooms/room-lead.js";
import { createLeaveNoteTool } from "../agents/leave-note-tool.js";
import { startForNote } from "../agents/personal-runs.js";
import { roomRunDeps } from "../rooms/room-message.js";
import { createPersonalHelperTools } from "../agents/personal-helper-tools.js";
import { createAgentChangeTool } from "../agents/personal-change-tool.js";
import { createAgentNewTool } from "../agents/personal-new-tool.js";
import { createProjectTools } from "./project-tools.js";
import { createMcpAdminTools } from "./mcp-admin-tools.js";
import { createMemoryTools } from "../memory/index.js";
import { createArikernelBridgeTools, kernelBridgeClass } from "./arikernel-bridge.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";

const ORIGINAL_BUILD_APP_EXECUTE = Symbol("originalBuildAppExecute");

type RuntimeBoundBuildApp = ToolDefinition & {
  [ORIGINAL_BUILD_APP_EXECUTE]?: ToolDefinition["execute"];
};

export function bindBuildAppRuntime(
  tool: ToolDefinition,
  activeRuntimeBySession: ToolPluginContext["activeRuntimeBySession"],
): ToolDefinition {
  if (tool.name !== "build_app") return tool;
  const bound = tool as RuntimeBoundBuildApp;
  const originalExecute = bound[ORIGINAL_BUILD_APP_EXECUTE] ?? tool.execute;
  const runtimeBound: RuntimeBoundBuildApp = {
    ...tool,
    [ORIGINAL_BUILD_APP_EXECUTE]: originalExecute,
    execute: async (args, signal) => {
      const sessionId = sessionIdOf(args);
      const runtime = sessionId ? activeRuntimeBySession.get(sessionId) : undefined;
      if (!runtime) return originalExecute(args, signal);
      const enrichedArgs = { ...args };
      enrichedArgs._runtimeProvider ??= runtime.provider;
      enrichedArgs._runtimeModel ??= runtime.model;
      return originalExecute(enrichedArgs, signal);
    },
  };
  return runtimeBound;
}

export const plugins: ToolPlugin[] = [
  {
    id: "core",
    async register(ctx) {
      // Seeds allTools into the registry with audience-based defer flags.
      // The bootstrap loop's "already registered? skip" check then leaves
      // those entries alone; the three extras below land with defer:true.
      buildToolRegistry();
      const buildAppIdx = allTools.findIndex((tool) => tool.name === "build_app");
      if (buildAppIdx >= 0) {
        const runtimeBound = bindBuildAppRuntime(allTools[buildAppIdx], ctx.activeRuntimeBySession);
        allTools[buildAppIdx] = runtimeBound;
        const entry = ctx.registry.getEntry("build_app");
        ctx.registry.register(runtimeBound, entry ? {
          defer: entry.defer,
          tags: entry.tags,
          searchHint: entry.searchHint,
          toolClass: entry.toolClass,
          mcpSource: entry.mcpSource,
        } : undefined);
      }
      const { settingTool } = await import("./setting-tool.js");
      return [...allTools, createHttpRequestTool(ctx.secretsStore), settingTool];
    },
  },
  {
    id: "memory",
    register(ctx) {
      return createMemoryTools(ctx.memoryIndex);
    },
  },
  {
    // A move from another agent app: its memory, chats, skills and schedules
    // land through the memory index and the scheduler this context holds.
    id: "agentMigration",
    async register(ctx) {
      const { createAgentMigrationTool } = await import("../agent-migration/tool.js");
      return [createAgentMigrationTool(ctx.memoryIndex, ctx.cronService)];
    },
  },
  {
    // What a build agent ends its run with (auto-build/agents/agent-report.ts).
    // Registered here, not in allTools, on purpose: the engine takes a report
    // from a slot in this process, and a run whose every tool can be rebuilt
    // in a worker process is moved to one, where the slot would not be.
    id: "buildReports",
    async register() {
      const { REPORT_TOOLS } = await import("../auto-build/agents/report-tools.js");
      return [...REPORT_TOOLS];
    },
  },
  {
    // request_secret / request_secrets raise their card on the calling
    // session's event sink, which the dispatcher stamps on every call.
    id: "secrets",
    register(ctx) {
      return createSecretTools(ctx.secretsStore, undefined);
    },
  },
  {
    id: "browser",
    register(ctx) {
      return createBrowserTools(() => ctx.activeBrowserSessionIdRef.value);
    },
  },
  {
    id: "android",
    register() {
      return createAndroidTools();
    },
  },
  {
    id: "ios",
    register() {
      return createIosTools();
    },
  },
  {
    id: "browserSecretCapture",
    async register(ctx) {
      const { createBrowserSecretCaptureTool } = await import("../browser/secret-capture.js");
      return [createBrowserSecretCaptureTool(ctx.secretsStore, () => ctx.activeBrowserSessionIdRef.value)];
    },
  },
  {
    id: "browserSecretFill",
    async register(ctx) {
      const { createBrowserSecretFillTool } = await import("../browser/secret-fill.js");
      return [createBrowserSecretFillTool(ctx.secretsStore, () => ctx.activeBrowserSessionIdRef.value)];
    },
  },
  {
    id: "sessionStatus",
    async register(ctx) {
      const { createSessionStatusTool } = await import("./session-status-tool.js");
      return [createSessionStatusTool(() => ctx.activeBrowserSessionIdRef.value)];
    },
  },
  {
    id: "readMyLogs",
    async register(ctx) {
      const { createReadMyLogsTool } = await import("./read-my-logs-tool.js");
      return [createReadMyLogsTool(() => ctx.activeBrowserSessionIdRef.value)];
    },
  },
  {
    id: "figuresCheck",
    async register() {
      const { figuresCheckTool } = await import("./figures-check-tool.js");
      return [figuresCheckTool];
    },
  },
  {
    id: "voiceVisual",
    async register() {
      const { createVoiceVisualTool } = await import("../voice/voice-visual-tool.js");
      return [createVoiceVisualTool()];
    },
  },
  {
    id: "cameraWatch",
    async register() {
      const { createCameraWatchTool } = await import("../voice/camera-watch-tool.js");
      return [createCameraWatchTool()];
    },
  },
  {
    id: "images",
    register() { return imageTools; },
  },
  {
    id: "protocols",
    register() { return createProtocolFamilyTools(); },
  },
  {
    id: "cron",
    register(ctx) { return createCronTools(ctx.cronService); },
  },
  {
    id: "agents",
    register(ctx) { return [...createAgentTools(), ...createPersonalAgentTools(), ...createPersonalHelperTools(), createAgentChangeTool(ctx.cronService), createAgentNewTool(ctx.cronService), ...createRoomTools(roomRunDeps), createLeaveNoteTool(startForNote)]; },
  },
  {
    id: "projects",
    register() { return createProjectTools(); },
  },
  {
    id: "mcpAdmin",
    register() { return createMcpAdminTools(); },
  },
  {
    id: "handlers",
    // work_note: the hand-over note between agents working in one project (ADR 0007).
    // scratch_checkout: a scratch checkout of any commit (agency/scratch-checkout.ts).
    register() { return [...createHandlerTools(), workNoteTool, workAssignTool, scratchCheckoutTool]; },
  },
  {
    id: "apps",
    register() {
      return appTools;
    },
  },
  {
    id: "issues",
    register() { return issueTools; },
  },
  {
    // Full-agent only — kept out of BRIDGE_PLUGIN_IDS so escalate doesn't
    // surface to the main chat. Routing the human user "up" to a manager
    // has no meaning; only sub-agents have a reportsTo to walk.
    id: "escalation",
    register() { return [agentEscalate]; },
  },
  {
    id: "arikernelBridge",
    // Per-tool toolClass differs across bridges, so this plugin self-registers
    // into ctx.registry with the right metadata. Bootstrap's dedup-by-name
    // pass then leaves these alone and just collects them into allAgentTools.
    register(ctx) {
      const tools = createArikernelBridgeTools();
      for (const bridge of tools) {
        const cls = kernelBridgeClass(bridge);
        ctx.registry.register(bridge, {
          defer: true,
          tags: ["arikernel", "kernel-bridge", ...(cls ? [cls] : [])],
          searchHint: bridge.description.slice(0, 80),
          toolClass: cls,
        });
      }
      return tools;
    },
  },
];

/** Plugin ids whose tools belong in bridgeTools[] (chat-runner subset). */
export const BRIDGE_PLUGIN_IDS: ReadonlySet<string> = new Set([
  // readMyLogs: bridge channels (Telegram/WhatsApp) were missing the action-
  // history tool, so "what did we do?" over the bridge had no way to answer.
  "memory", "readMyLogs", "browserSecretCapture", "sessionStatus", "browser", "images", "protocols", "issues",
]);
