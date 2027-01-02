import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AgentOptions } from "../../providers/types.js";
import { agentRunShortfall, runAgentViaCanonical } from "../../canonical-loop/index.js";
import { lastWholeRows } from "../../context-manager/whole-calls.js";
import { stripEphemeralMessages } from "../../providers/sanitize.js";
import { extractAgentOutput } from "../../server-utils.js";
import { SecurityLayer } from "../../security/index.js";
import type { LAXConfig, Session, ToolDefinition } from "../../types.js";
import type { SecretsStore } from "../../secrets.js";
import type { ToolPolicy } from "../../tool-policy/index.js";
import { createLogger } from "../../logger.js";
import { WORKER_SYSTEM_PROMPT_TEMPLATE } from "./prompts.js";
import { renderPromptSection } from "../../context/system-prompt-builder.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { BUILDER_KIT } from "../../tools/tool-kits.js";

const logger = createLogger("server.background-jobs.workers");

export interface WorkerRunnerDeps {
  config: LAXConfig;
  dataDir: string;
  secretsStore: SecretsStore;
  security: SecurityLayer;
  toolPolicy: ToolPolicy;
  allAgentTools: ToolDefinition[];
  getOrCreateSession: (id: string) => Session;
  saveSession: (s: Session) => Promise<void>;
}

export function registerWorkerRunnerForServer(deps: WorkerRunnerDeps): void {
  const { config, dataDir, secretsStore, security, toolPolicy, allAgentTools, getOrCreateSession, saveSession } = deps;
  import("../../worker-session.js").then(({ registerWorkerRunner }) => {
    registerWorkerRunner(async (workerSession, message) => {
      const { resolveProvider } = await import("../../agent-request/index.js");
      const { onChosenProvider } = await import("../../agent-request/unattended-provider.js");
      const sessionId = workerSession.id;
      const { provider, apiKey, model } = onChosenProvider(await resolveProvider(config, secretsStore, dataDir));

      const workerPrompt = WORKER_SYSTEM_PROMPT_TEMPLATE(workerSession.workingDir);
      const workerTools = allAgentTools.filter(t => BUILDER_KIT.includes(t.name));
      const session = getOrCreateSession(sessionId);
      const hasExistingApp = existsSync(join(workerSession.workingDir, "index.html"));
      const history = hasExistingApp ? lastWholeRows(session.messages, 10) : [];
      const result = await runAgentViaCanonical(message, history, {
        apiKey, model,
        provider: provider as AgentOptions["provider"],
        systemPrompt: workerPrompt,
        renderedPromptSections: [renderPromptSection({
          id: "app-builder-worker",
          label: "App Builder Worker",
          type: "static",
          policy: "required",
          spentOn: "system_prompt",
          text: workerPrompt,
        })],
        tools: workerTools,
        security, toolPolicy, sessionId,
        callContext: "delegated",
        maxIterations: 15,
        opType: OP_TYPE.appBuilder,
        lane: "background",
      });
      delete session.compactionCheckpoint; // it stood for rows of the run before
      session.messages = stripEphemeralMessages(result.messages).filter(m => m.role !== "system");
      session.updatedAt = Date.now(); saveSession(session);
      const shortfall = agentRunShortfall(result);
      if (shortfall) throw new Error(`the builder did not finish: ${shortfall}`);
      return extractAgentOutput(result.messages);
    });
    logger.info("[workers] Runner registered");
  }).catch(() => {});
}
