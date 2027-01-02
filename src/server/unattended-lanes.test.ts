// Every lane that runs with no person watching, driven for real up to the model: when
// the provider chosen for it is signed out, the resolver names another that is connected,
// and no lane may run on that one.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-unattended-lanes-"));
process.env.LAX_DATA_DIR = dataDir;
process.env.LAX_WORKSPACE = join(dataDir, "workspace");

const held = vi.hoisted(() => ({
  ran: vi.fn(async () => { throw new Error("it ran"); }),
  moved: { provider: "xai", apiKey: "key-xai", model: "grok", tools: [], providerSwitch: { from: "anthropic", to: "xai", reason: "credential-unavailable" } },
  surgeon: null as null | ((dir: string, task: string) => Promise<unknown>),
  worker: null as null | ((session: object, task: string) => Promise<unknown>),
  voice: null as null | ((turn: object) => Promise<unknown>),
}));
vi.mock("../agent-request/index.js", async (importOriginal) => ({
  ...(await importOriginal<object>()), resolveProvider: async () => held.moved, prepareAgentRequest: async () => held.moved,
}));
vi.mock("../agent-request/resolve-provider.js", async (importOriginal) => ({ ...(await importOriginal<object>()), resolveProvider: async () => held.moved }));
vi.mock("../canonical-loop/index.js", async (importOriginal) => ({ ...(await importOriginal<object>()), runAgentViaCanonical: held.ran }));
vi.mock("../autopilot/start.js", () => ({ startAutopilot: held.ran }));
vi.mock("../self-edit/generic-surgeon.js", () => ({ registerGenericSurgeon: (run: typeof held.surgeon) => { held.surgeon = run; } }));
vi.mock("../worker-session.js", async (importOriginal) => ({ ...(await importOriginal<object>()), registerWorkerRunner: (run: typeof held.worker) => { held.worker = run; } }));
vi.mock("../voice/audio-ws.js", () => ({ setupVoiceWebSocket: vi.fn(), setVoiceSessionFactory: vi.fn() }));
vi.mock("../voice/keep-ready.js", () => ({ startKeepVoiceReady: vi.fn() }));
vi.mock("../voice/voice-session/index.js", async (importOriginal) => ({
  ...(await importOriginal<object>()), createVoiceSessionFactory: (run: typeof held.voice) => { held.voice = run; return () => ({}); },
}));
vi.mock("../secrets.js", async (importOriginal) => ({ ...(await importOriginal<object>()), getOrInitSecretsStore: () => ({}) }));

const { getRuntimeConfig } = await import("../config.js");
const { invokeDefinition } = await import("../agents/invoke.js");
const { AgentTemplateStore } = await import("../agent-store/index.js");
const { EventBus } = await import("../event-bus.js");
const { SecurityLayer } = await import("../security/index.js");

const config = { ...getRuntimeConfig(), workspace: join(dataDir, "workspace") };
const deps = {
  config, dataDir, secretsStore: {}, toolPolicy: {}, allAgentTools: [], bridgeTools: [], memoryIndex: {}, memoryManager: {},
  security: new SecurityLayer(config.workspace, "unrestricted"), integrations: { getAgentContext: () => "" },
  getOrCreateSession: (id: string) => ({ id, title: "", messages: [], createdAt: 1, updatedAt: 1 }), saveSession: async () => {}, flushSession: async () => {},
};
const withDeps = <T,>(register: (given: T) => unknown, more: object = {}): unknown => register({ ...deps, ...more } as unknown as T);

const LANES: Record<string, () => Promise<unknown>> = {
  "a scheduled job": async () => {
    let execute: ((id: string, prompt: string, ctx: object) => Promise<unknown>) | undefined;
    const { registerCronRunner } = await import("./background-jobs/cron-runner.js");
    withDeps(registerCronRunner, {
      cronReportsDir: dataDir,
      cronService: { onExecute: (run: typeof execute) => { execute = run; }, onAgentJob: vi.fn(), onAgentJobPaused: vi.fn(), onChange: vi.fn(), get: () => ({ id: "j", name: "Job" }), registerRunAbort: vi.fn(), unregisterRunAbort: vi.fn() },
    });
    return execute!("j", "Do it.", { runsIn: () => {} });
  },
  "a spawned agent": async () => {
    const { registerHandlerEvents } = await import("./handler-events.js");
    withDeps(registerHandlerEvents, { sessions: new Map(), sessionStore: {}, agentRunStore: { save: () => {} }, agentTemplateStore: AgentTemplateStore.getInstance(), broadcastAll: () => {} });
    const ended = new Promise<unknown>((resolve) => { EventBus.on("handler:agent-result", resolve); });
    const workDir = join(config.workspace, "apps", "a");
    mkdirSync(workDir, { recursive: true });
    invokeDefinition({ id: "k", name: "Worker", role: "code", systemPrompt: "Work.", allowedTools: ["read"], description: "" }, "Do it.", { workDir });
    const end = await ended;
    expect(end).toMatchObject({ success: false, notConnected: "anthropic" }); // a fact its scheduler holds the job on
    throw new Error(JSON.stringify(end));
  },
  "the self-edit surgeon": async () => {
    withDeps((await import("./background-jobs/self-edit-surgeon-runner.js")).registerSelfEditSurgeonForServer);
    await vi.waitFor(() => expect(held.surgeon).not.toBeNull());
    return held.surgeon!(dataDir, "Do it.");
  },
  "an app builder": async () => {
    withDeps((await import("./background-jobs/worker-runner.js")).registerWorkerRunnerForServer);
    await vi.waitFor(() => expect(held.worker).not.toBeNull());
    return held.worker!({ id: "w", workingDir: dataDir }, "Do it.");
  },
  "a review of a finished turn": async () => {
    const { runReviewFork } = await import("./background-jobs/review-fork.js");
    return runReviewFork({ sessionId: "r", tools: [], systemPrompt: "s", message: "m" } as unknown as Parameters<typeof runReviewFork>[0], deps as unknown as Parameters<typeof runReviewFork>[1]);
  },
  "a spoken turn": async () => {
    withDeps((await import("./voice-ws.js")).setupVoiceWs, { activeOnEventBySession: new Map() });
    await vi.waitFor(() => expect(held.voice).not.toBeNull());
    return held.voice!({ text: "Do it.", attachments: [], sessionId: "v", signal: new AbortController().signal, onDelta: () => {} });
  },
  "a worker a chat hands work to": async () => {
    const { configureDelegatedRuntime } = await import("../ops/tools/shared.js");
    return configureDelegatedRuntime({ id: "op-d", lane: "interactive", contextPack: { routing: { lane: "interactive", targetPin: { provider: "anthropic" } } } } as never, "chat");
  },
  "a check the harness submits": async () => {
    const { configureWorkerOpRuntime } = await import("../canonical-loop/worker-op-runtime.js");
    return configureWorkerOpRuntime({ id: "op-w", contextPack: { routing: { lane: "interactive" } } } as never, "agent-op-w", {} as never);
  },
  "a step of an app build": async () => (await import("../canonical-loop/adapters/app-build-provider-factory.js")).defaultProviderAdapterFactory("gemini" as never, {} as never),
  "autopilot, from its page": async () => {
    const { handleAutopilotRoutes } = await import("../routes/autopilot.js");
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ topic: "t", scope: [] }))]), { headers: {} });
    let text = "";
    const res = { status: 0, writeHead(s: number) { res.status = s; return res; }, setHeader: () => res, end: (body?: string) => { text = body ?? ""; return res; } };
    await handleAutopilotRoutes("POST", new URL("http://127.0.0.1/api/autopilot/start"), req as never, res as never, deps as never, "operator");
    expect(res.status).toBe(400);
    throw new Error(text);
  },
  "autopilot, from its tool": async () => {
    const { autopilotStartTool, setAutopilotToolsContext } = await import("../autopilot/tools.js");
    const { onChosenProvider } = await import("../agent-request/unattended-provider.js");
    setAutopilotToolsContext(async () => onChosenProvider(held.moved as never));
    const answer = await autopilotStartTool.execute({ topic: "t", scope: [] });
    expect(answer.isError).toBe(true);
    throw new Error(String(answer.content));
  },
};

beforeEach(() => { held.ran.mockClear(); });

it.each(Object.entries(LANES))("%s says which provider to connect, and runs on no other", async (_name, run) => {
  await expect(run()).rejects.toThrow(/Claude.*isn't connected.*not moved to another provider/);
  expect(held.ran).not.toHaveBeenCalled();
});
