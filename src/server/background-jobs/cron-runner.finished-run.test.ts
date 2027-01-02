// A scheduled job's run, from the model's last words to the status the cron
// service records: decided by how the run ended, never by what the report
// says (agents/result-guard.ts; the corpus is agents/report-words.test-helper.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../types.js";
import { createPromptTelemetry, measurePromptSection } from "../../prompt-telemetry.js";
import { REPORT_WORDS } from "../../agents/report-words.test-helper.js";

const { prepareAgentRequest, runAgentViaCanonical } = vi.hoisted(() => ({ prepareAgentRequest: vi.fn(), runAgentViaCanonical: vi.fn() }));

vi.mock("../../agent-request/index.js", () => ({ prepareAgentRequest }));
vi.mock("../../canonical-loop/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canonical-loop/index.js")>()),
  runAgentViaCanonical,
}));
vi.mock("../../security/index.js", () => ({
  SecurityLayer: class {
    addAllowedPath() {}
    removeAllowedPath() {}
  },
}));
vi.mock("../../security/layer/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../security/layer/index.js")>()),
  loadFileAccessModeAtLeast: vi.fn(() => "workspace"),
}));
vi.mock("../../autonomy/profile-store.js", () => ({ setSessionProfile: vi.fn(), clearSessionProfile: vi.fn() }));
vi.mock("../../browser/session-owner-registry.js", () => ({
  registerSessionOwner: vi.fn(), clearSessionOwner: vi.fn(), jobBrowserProfile: vi.fn(() => ({ kind: "job", jobId: "job" })), setJobExistsCheck: vi.fn(),
}));
vi.mock("../../chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));
vi.mock("../../browser/index.js", () => ({ closeBrowser: vi.fn(async () => undefined) }));

import { registerCronRunner } from "./cron-runner.js";

const PROMPT = "Refresh the data files for the tracker app, rebuild the odds file and run the store refresh. Report one line: the as-of date in the data file, games with odds, and the store result.";

let workspace: string;
beforeEach(() => {
  vi.clearAllMocks();
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "lax-cron-finished-")));
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

/** Run one scheduled job whose model's last words are `report` and whose run ended `stopReason`. */
async function runJob(report: string, stopReason = "end_turn"): Promise<{ status?: string; output: string; errorMessage?: string; reportPath?: string }> {
  const tools: ToolDefinition[] = [{ name: "read", description: "read", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) }];
  prepareAgentRequest.mockResolvedValueOnce({
    apiKey: "key", provider: "anthropic", model: "claude-opus-4-6", tools,
    promptTelemetry: createPromptTelemetry({
      profile: "full", provider: "anthropic", model: "claude-opus-4-6", prompt: "p", tools,
      allToolCount: 1, historyMessageCount: 0, sections: [measurePromptSection("core", "static", "p")],
    }),
  });
  runAgentViaCanonical.mockResolvedValueOnce({
    messages: [{ role: "user", content: PROMPT }, { role: "assistant", content: report }],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, stopReason, committedWork: true,
  });
  let execute: ((jobId: string, prompt: string, context: unknown) => Promise<unknown>) | undefined;
  registerCronRunner({
    config: { workspace, maxIterations: 30 } as never, dataDir: workspace, memoryIndex: {} as never, memoryManager: {} as never,
    secretsStore: {} as never, toolPolicy: {} as never,
    cronService: { onExecute: vi.fn((h) => { execute = h; }), onAgentJob: vi.fn(), onAgentJobPaused: vi.fn(), onChange: vi.fn(), get: vi.fn(() => ({ id: "job-1", name: "Tracker data" })), registerRunAbort: vi.fn(), unregisterRunAbort: vi.fn() } as never,
    integrations: { getAgentContext: () => "" } as never, allAgentTools: tools, bridgeTools: [], cronReportsDir: join(workspace, "reports"),
    getOrCreateSession: vi.fn(() => ({ id: "s", title: "", messages: [], createdAt: 0, updatedAt: 0 }) as never), saveSession: vi.fn(async () => {}),
  });
  return await execute!("job-1", PROMPT, { runsIn: () => {} }) as { status?: string; output: string; errorMessage?: string; reportPath?: string };
}

describe("a scheduled job's finished run", () => {
  // The job's prompt asks for one line. It delivered this one on 2026-12-21
  // and was recorded as failed: "off-topic (2/25 prompt keywords matched)".
  it("is a success with its report filed when the run ended on its own with the one line it was asked for", async () => {
    const line = "As of 12/20/2026 | Odds: 78/78 games | Store finder blocked (HTTP 403); retries exceeded the 20-minute limit, previous list retention unconfirmed.";
    const ran = await runJob(line);
    expect(ran).toMatchObject({ status: "success", output: line });
    expect(readFileSync(ran.reportPath!, "utf-8")).toContain(line);
  });

  it("gets the same status for every report in the corpus: a success when the run ended on its own, a failure when it did not", async () => {
    for (const report of REPORT_WORDS) {
      expect((await runJob(report)).status, report.slice(0, 50)).toBe("success");
      const cut = await runJob(report, "max_iterations");
      expect(cut.status, report.slice(0, 50)).toBe("failed");
      expect(cut.errorMessage).toBe("the run did not finish: the run stopped before finishing (step limit or checkpoint)");
    }
  });
});
