import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPromptTelemetry, measurePromptSection } from "../../prompt-telemetry.js";

const { prepareAgentRequest, runAgentViaCanonical, waitForSessionAgents, fileMissionReport } = vi.hoisted(() => ({
  prepareAgentRequest: vi.fn(),
  runAgentViaCanonical: vi.fn(),
  waitForSessionAgents: vi.fn(),
  fileMissionReport: vi.fn(() => ({ output: "filed" })),
}));
vi.mock("../../agent-request/index.js", () => ({ prepareAgentRequest }));
vi.mock("../../canonical-loop/index.js", () => ({ runAgentViaCanonical, agentRunShortfall: () => null }));
vi.mock("../../agency/handler.js", () => ({ Handler: { getInstance: () => ({ waitForSessionAgents }) } }));
vi.mock("../../cron/mission-report.js", () => ({ fileMissionReport }));
vi.mock("../../security/index.js", () => ({ SecurityLayer: class { addAllowedPath() {} removeAllowedPath() {} } }));
vi.mock("../../security/layer/index.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../security/layer/index.js")>(), loadFileAccessModeAtLeast: vi.fn(() => "workspace") }));
vi.mock("../../chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));
vi.mock("../../browser/index.js", () => ({ closeBrowser: vi.fn(async () => undefined) }));

import { registerCronRunner } from "./cron-runner.js";

let workspace: string;
beforeEach(() => {
  vi.clearAllMocks();
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "lax-cron-sub-agents-")));
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

async function outputFiledFor(calledTool: string, text: string): Promise<unknown> {
  prepareAgentRequest.mockResolvedValueOnce({
    apiKey: "key", provider: "openai", model: "m-1", tools: [],
    promptTelemetry: createPromptTelemetry({
      profile: "full", provider: "openai", model: "m-1", prompt: "p", tools: [],
      allToolCount: 0, historyMessageCount: 0, sections: [measurePromptSection("core", "static", "p")],
    }),
  });
  runAgentViaCanonical.mockResolvedValueOnce({
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: calledTool, input: {} }] },
      { role: "assistant", content: text },
    ],
    stopReason: "end_turn",
  });
  let execute: ((jobId: string, prompt: string, context: unknown) => Promise<unknown>) | undefined;
  registerCronRunner({
    config: { workspace, maxIterations: 30 } as never, dataDir: workspace, memoryIndex: {} as never, memoryManager: {} as never,
    secretsStore: {} as never, toolPolicy: {} as never,
    cronService: { onExecute: vi.fn((h) => { execute = h; }), onAgentJob: vi.fn(), onAgentJobPaused: vi.fn(), onChange: vi.fn(), get: vi.fn(() => ({ id: "job-1", name: "Daily" })), registerRunAbort: vi.fn(), unregisterRunAbort: vi.fn() } as never,
    integrations: { getAgentContext: () => "" } as never, allAgentTools: [], bridgeTools: [], cronReportsDir: join(workspace, "reports"),
    getOrCreateSession: vi.fn(() => ({ id: "s", title: "", messages: [], createdAt: 0, updatedAt: 0 }) as never), saveSession: vi.fn(async () => {}),
  });
  await execute!("job-1", "research the market", { runsIn: () => {} });
  return (fileMissionReport.mock.calls as unknown as Array<[{ output: string }]>)[0][0].output;
}

const OWN = "The mission's own report text.";

describe("a mission that spawned sub-agents", () => {
  it("adds a shorter sub-agent result after its own report", async () => {
    waitForSessionAgents.mockResolvedValueOnce(["short"]);
    expect(await outputFiledFor("agent_spawn", OWN)).toBe(`${OWN}\n\n---\n\nshort`);
  });

  it("files the sub-agents' results alone when they say more than its own report", async () => {
    const long = "y".repeat(200);
    waitForSessionAgents.mockResolvedValueOnce([long, "two"]);
    expect(await outputFiledFor("delegate", OWN)).toBe(`${long}\n\n---\n\ntwo`);
  });

  it("files its own report when the wait fails", async () => {
    waitForSessionAgents.mockRejectedValueOnce(new Error("gone"));
    expect(await outputFiledFor("agent_spawn", OWN)).toBe(OWN);
  });

  it("does not wait when it spawned none", async () => {
    expect(await outputFiledFor("web_search", OWN)).toBe(OWN);
    expect(waitForSessionAgents).not.toHaveBeenCalled();
  });
});
