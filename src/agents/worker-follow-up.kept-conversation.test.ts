// A worker's conversation is there for a follow-up only because the run that
// started it asked for it to be kept (worker-kinds.ts). worker-follow-up.test.ts
// replaces invoke.js and fills the kept conversation by hand, so it passed with
// that request gone and every follow-up refused. Here everything between
// invokeWorkerKind and the model is the product's own: invoke.js, the server's
// run driver, the canonical loop and the agent_message tool. Only the provider
// is a fake. It is a file of its own because that mock covers its whole file.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Adapter, TurnInput } from "../canonical-loop/public/build-adapters.js";

const { TASK, ANSWER, FOLLOW_UP, SECOND_ANSWER, handed } = vi.hoisted(() => ({
  TASK: "Which file defines the port?",
  ANSWER: "The port is defined in alpha.ts.",
  FOLLOW_UP: "Now name the file that reads it.",
  SECOND_ANSWER: "It is read in beta.ts.",
  /** What the model was handed on each run's first turn, a run per entry. The
   *  loop may ask a run that only answered once more; that turn adds nothing. */
  handed: new Map<string, { role: string; text: string }[]>(),
}));

vi.mock("../agent-request/resolve-provider.js", () => ({
  resolveProvider: async () => ({ provider: "local", model: "fake-model", apiKey: "ollama", authSource: "sentinel" }),
}));
vi.mock("../canonical-loop/provider-adapter-factory.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveProviderRuntime: async () => ({
    identity: {
      provider: "local", credentialProvider: "local", authSource: "sentinel", model: "fake-model", runtime: "openai-compat",
      target: { kind: "local-config", endpointFingerprint: "1".repeat(64) },
    },
    apiKey: "ollama",
  }),
  createProviderAdapterFactory: async () => async (): Promise<Adapter> => ({
    name: "fake", version: "1",
    async runTurn(input: TurnInput, report) {
      const messages = input.messages.map((m) => ({ role: m.role, text: JSON.stringify(m.content) }));
      if (!handed.has(input.opId)) handed.set(input.opId, messages);
      const text = messages.some((m) => m.text.includes(FOLLOW_UP)) ? SECOND_ANSWER : ANSWER;
      report({ kind: "message_finalized", message: { messageId: `answer-${input.opId}-${input.turnIdx}`, role: "assistant", content: { text } } });
      return { providerState: { adapterName: "fake", adapterVersion: "1", providerPayload: null }, terminalReason: "done", modelStop: "ended" };
    },
    async abort() { /* a scripted turn has nothing in flight */ },
  }),
}));

import { invokeWorkerKind } from "./worker-kinds.js";
import { _resetFollowUpsForTest } from "./worker-follow-up.js";
import { _resetAgentRunDriverForTest } from "./runtime.js";
import { AgentRunStore, AgentTemplateStore } from "../agent-store/index.js";
import { Handler } from "../agency/handler.js";
import { createHandlerTools } from "../agency/handler-tools.js";
import { resetCanonicalRuntime, resetScheduler } from "../canonical-loop/index.js";
import { loadConfig } from "../config.js";
import { EventBus } from "../event-bus.js";
import { getLaxDir } from "../lax-data-dir.js";
import { SecurityLayer } from "../security/index.js";
import { registerHandlerEvents } from "../server/handler-events.js";
import { ToolPolicy } from "../tool-policy/index.js";

type RegisterDeps = Parameters<typeof registerHandlerEvents>[0];
interface RunResult { agentId: string; result: string; success?: boolean }

const results: RunResult[] = [];
const onResult = (d: unknown) => { results.push(d as RunResult); };

beforeAll(() => {
  const config = loadConfig();
  registerHandlerEvents({
    config, dataDir: getLaxDir(), sessions: new Map(), allAgentTools: [], broadcastAll: () => {},
    security: new SecurityLayer(config.workspace, "common"), toolPolicy: new ToolPolicy({ defaultDecision: "deny", rules: [] }),
    agentRunStore: AgentRunStore.getInstance(), agentTemplateStore: AgentTemplateStore.getInstance(),
    // Read only for the briefing in the worker's system prompt.
    sessionStore: {} as RegisterDeps["sessionStore"],
    memoryIndex: { recallRecentFacts: () => [], search: async () => [] } as unknown as RegisterDeps["memoryIndex"],
    secretsStore: { list: () => [] } as unknown as RegisterDeps["secretsStore"],
    integrations: { getAgentContext: () => "" } as unknown as RegisterDeps["integrations"],
  });
  EventBus.on("handler:agent-result", onResult);
});
beforeEach(() => { results.length = 0; handed.clear(); });
afterEach(() => { _resetFollowUpsForTest(); Handler.resetInstance(); });
afterAll(() => {
  EventBus.removeAllListeners();
  _resetAgentRunDriverForTest();
  resetCanonicalRuntime();
  resetScheduler();
});

const finished = (runId: string) => vi.waitFor(() => {
  const result = results.find((r) => r.agentId === runId);
  if (!result) throw new Error(`run ${runId} has not finished`);
  return result;
}, { timeout: 10_000, interval: 10 });

const message = (agent_id: string, text: string) =>
  createHandlerTools().find((t) => t.name === "agent_message")!.execute({ agent_id, message: text });

describe("agent_message to a worker that has finished", () => {
  it("starts the same worker again with its first task and answer before the message, once per finished run", async () => {
    const first = invokeWorkerKind("read-only", TASK, {});
    expect(await finished(first.runId)).toMatchObject({ success: true, result: ANSWER });

    const sent = await message(first.runId, FOLLOW_UP);
    expect(sent.content).not.toMatch(/no longer kept/);
    expect(sent.isError).toBeFalsy();
    const secondRun = /as run (field-agent-[\w-]+)/.exec(sent.content)?.[1];
    expect(secondRun, sent.content).toBeDefined();
    expect(secondRun).not.toBe(first.runId);
    expect(await finished(secondRun!)).toMatchObject({ success: true, result: SECOND_ANSWER });

    expect(handed.size).toBe(2);
    const conversation = [...handed.values()][1];
    const at = (role: string, text: string) => conversation.findIndex((m) => m.role === role && m.text.includes(text));
    expect(at("user", TASK)).toBeGreaterThanOrEqual(0);
    expect(at("assistant", ANSWER)).toBeGreaterThan(at("user", TASK));
    expect(at("user", FOLLOW_UP)).toBeGreaterThan(at("assistant", ANSWER));

    // The conversation went to the second run, so the first has none to go on from.
    const again = await message(first.runId, "And once more.");
    expect(again.isError).toBe(true);
    expect(again.content).toMatch(/has finished/);
    expect(handed.size).toBe(2);
  });

  it("is refused for a run that never existed, and starts nothing", async () => {
    const sent = await message("field-agent-never-was", FOLLOW_UP);
    expect(sent.isError).toBe(true);
    expect(sent.content).toMatch(/not found/);
    expect(handed.size).toBe(0);
  });
});
