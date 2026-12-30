/**
 * What someone who isn't the owner receives of a turn whose model server gave
 * trouble: an app or a peer (caller-turn.ts), and a sender on a messaging
 * channel (inbound-channel-runner.ts). The chat's own text holds the owner's
 * error lines, and its final repair rewrites them: cut out of the repaired text
 * by their exact spelling, one that came first in the reply went out whole, the
 * server's address in it (2026-12-28).
 *
 * The turn runner, its event wiring, the canonical loop and its recovery are
 * the real ones. The model is scripted.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Adapter } from "../canonical-loop/public/build-adapters.js";
import type { ServerContext } from "../server-context.js";
import type { Session } from "../types.js";
import type { CallerTurnEvent } from "./caller-turn.js";

const previousDataDir = process.env.LAX_DATA_DIR;
const dir = mkdtempSync(join(tmpdir(), "lax-strangers-turn-"));
process.env.LAX_DATA_DIR = dir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dir, { recursive: true, force: true });
});

/** What the model does at each step: say something, throw, report an error
 *  (after what it `says`), or answer with what the loop can't keep, as a full disk does. */
type Step = string | Error | { reports: string; code?: string; says?: string } | { breaks: string };
const model = vi.hoisted(() => ({ steps: [] as Step[] }));
vi.mock("../canonical-loop/chat-runner/register-adapter.js", () => ({
  registerAdapterForChat: async (opId: string) => {
    const { registerAdapterForOp } = await import("../canonical-loop/public/delegated-runtime.js");
    let step = 0;
    const adapter: Adapter = {
      name: "scripted", version: "1",
      runTurn: async (_input, report) => {
        const does = model.steps[Math.min(step++, model.steps.length - 1)];
        if (does instanceof Error) throw does;
        if (typeof does === "object" && "breaks" in does) {
          return { get providerState(): never { throw new Error(does.breaks); }, terminalReason: "done" };
        }
        const says = (text: string) => {
          report({ kind: "stream_chunk", body: { delta: text } });
          report({ kind: "message_finalized", message: { messageId: `${opId}-reply-${step}`, role: "assistant", content: { text } } });
        };
        if (typeof does === "object") {
          if (does.says) says(does.says);
          report({ kind: "error", code: does.code ?? "http_400", message: does.reports, retryable: false });
          return { providerState: { adapterName: "scripted", adapterVersion: "1", providerPayload: {} }, terminalReason: "error" };
        }
        says(does);
        return { providerState: { adapterName: "scripted", adapterVersion: "1", providerPayload: {} }, terminalReason: "done" };
      },
      abort: async () => {},
    };
    registerAdapterForOp(opId, () => adapter);
  },
}));
vi.mock("../routes/chat/run-chat-turn/prepare-and-route.js", async () => {
  const { createPromptTelemetry } = await import("../prompt-telemetry.js");
  const runs = { provider: "local", model: "test-model" };
  return {
    preparePerTurnRequest: async () => ({
      ...runs, apiKey: "k", systemPrompt: "", renderedPromptSections: [], tools: [], cleanHistory: [], images: [],
      temperature: 0, maxIterations: 5, reasoningEffort: "medium", localModelCapabilityProfile: null,
      promptTelemetry: createPromptTelemetry({ ...runs, profile: "full", prompt: "", tools: [], allToolCount: 0, historyMessageCount: 0, sections: [] }),
    }),
    emitContextStatus: async () => {}, filterToolsForSession: (t: unknown) => t, applyDiscussPrefix: async (m: string) => m,
  };
});
vi.mock("../routing/index.js", async (original) => ({
  ...await original<typeof import("../routing/index.js")>(), routeMessage: async () => ({ destination: "agent" }),
}));
vi.mock("../routes/chat/system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));
vi.mock("../session/chat-title.js", async (original) => ({
  ...await original<typeof import("../session/chat-title.js")>(), nameChatAtFirstMessage: () => {}, nameChatAfterReply: async () => {},
}));
vi.mock("./bridge-media-forward.js", () => ({ forwardBridgeMedia: async () => true }));

const { runCallerTurn } = await import("./caller-turn.js");
const { createInboundChannelRunner } = await import("./inbound-channel-runner.js");
const { setMessagingBridge } = await import("../session/channel-registry.js");
const { REFUSED_TO_OTHERS, TROUBLE_TO_OTHERS, UNREACHABLE_TO_OTHERS } = await import("../canonical-loop/public/others-words.js");
const { refusalError } = await import("../canonical-loop/public/model-stop.js");

const HERE = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED", address: "127.0.0.1" }) });
/** One the turn is resumed after, at once. */
const ONCE = new Error("unexpected frame from http://192.168.1.20:11434/v1");
const ANSWER = "<think>two and two</think>There are 4 files.";

let seq = 0;
/** What the chat itself showed, for the owner. */
let shown: unknown[];
let ctx: ServerContext;
beforeEach(() => {
  shown = [];
  const session = { id: `s-${++seq}`, title: "", messages: [], createdAt: 1, updatedAt: 1 } as unknown as Session;
  ctx = {
    dataDir: dir, memoryManager: { persistTurn: async () => {} }, agentSync: { onChatEnd: () => {} },
    sessionStore: { load: () => session }, flushSession: async () => {}, getOrCreateSession: () => session, saveSession: async () => {},
    broadcastAll: () => 0, setActiveOnEvent: () => {}, setActiveRuntime: () => {}, setActiveBrowserSessionId: () => {},
    chatWs: { emit: () => {}, failChat: () => {}, failChatIfCurrent: () => true, startChat: () => ({ abort: new AbortController(), onEvent: (e: unknown) => shown.push(e) }) },
  } as unknown as ServerContext;
});

async function callerGets(...steps: Step[]): Promise<{ sent: CallerTurnEvent[]; reply: string }> {
  model.steps = steps;
  const sent: CallerTurnEvent[] = [];
  await runCallerTurn({ sessionId: `caller-${seq}`, message: "hi", attachments: [], projectId: undefined, ctx, requestRole: "operator" }, (e) => sent.push(e));
  const reply = sent.reduce((text, e) => (e.type === "delta" ? text + e.text : e.type === "replace" ? e.text : text), "");
  return { sent, reply };
}

async function senderGets(from: string, ...steps: Step[]): Promise<string> {
  model.steps = steps;
  setMessagingBridge("whatsapp", { isOwner: (phone: string) => phone === "15550001111" } as never);
  try {
    const reply = await createInboundChannelRunner({ getContext: async () => ctx })("whatsapp", { from, name: "Sam", text: "hi", sessionId: `whatsapp-${from}-${seq}` });
    return reply!.speakable!;
  } finally { setMessagingBridge("whatsapp", null); }
}

const OWNER = "15550001111", STRANGER = "15559990000";
const ADDRESS = /11434|192\.168|127\.0/;

describe("a turn whose model server gave trouble", () => {
  it("an error first, then an answer the final pass repairs: a caller gets the answer and no address", async () => {
    const { sent, reply } = await callerGets(ONCE, ANSWER);
    // The chat's own repaired text is what must not go out.
    const repaired = shown.find((e) => (e as { repair?: boolean }).repair) as { text: string; shown: string };
    expect(repaired.text).toBe("There are 4 files.");
    expect(repaired.shown).toMatch(/^Error: .*192\.168\.1\.20:11434/);
    expect(reply).toBe("There are 4 files.");
    expect(JSON.stringify(sent)).not.toMatch(ADDRESS);
    expect(JSON.stringify(sent)).not.toContain("Error:");
  }, 60_000);

  it("the same on a channel, to a stranger and to the owner", async () => {
    expect(await senderGets(STRANGER, ONCE, ANSWER)).toBe("There are 4 files.");
    expect(await senderGets(OWNER, ONCE, ANSWER)).toBe("There are 4 files.");
  }, 60_000);

  it("words said before a call that could not be read are a paragraph of their own", async () => {
    const steps: Step[] = [{ reports: "failed to parse tool call: unexpected end of input", says: "I'll count them." }, "There are 4 files."];
    const both = "I'll count them.\n\nThere are 4 files.";
    expect((await callerGets(...steps)).reply).toBe(both);
    expect(await senderGets(STRANGER, ...steps)).toBe(both);
    expect(await senderGets(OWNER, ...steps)).toBe(both);
    // The chat's own copy, for whoever replaces theirs with it.
    await callerGets(steps[0], "There are <think>four</think>4 files.");
    expect(shown.filter((e) => (e as { repair?: boolean }).repair).at(-1)).toMatchObject({ text: both });
  }, 60_000);

  it("a server that stays away is said without its address to anyone but the owner", async () => {
    const { sent, reply } = await callerGets(HERE);
    expect(reply).toBe("");
    expect(sent.filter((e) => e.type === "error")).toEqual([{ type: "error", message: UNREACHABLE_TO_OTHERS }]);
    expect(await senderGets(STRANGER, HERE)).toBe(`Something went wrong: ${UNREACHABLE_TO_OTHERS}`);
    expect(await senderGets(OWNER, HERE)).toMatch(ADDRESS);
  }, 60_000);

  it.each([
    ["a file on the owner's disk", "unable to load model: C:\\Users\\sam\\.ollama\\models\\blobs\\sha256-6a0746"],
    ["the address behind the provider", "upstream http://10.0.0.7:8443/v1 rejected the request"],
  ])("an error the provider reports, with %s in it, is said to nobody else as it came", async (_what, raw) => {
    const { sent, reply } = await callerGets({ reports: raw });
    expect(reply).toBe("");
    expect(sent.filter((e) => e.type === "error")).toEqual([{ type: "error", message: TROUBLE_TO_OTHERS }]);
    expect(JSON.stringify(sent)).not.toMatch(/ollama|10\.0\.0/);
    expect(await senderGets(STRANGER, { reports: raw })).toBe(`Something went wrong: ${TROUBLE_TO_OTHERS}`);
    expect(await senderGets(OWNER, { reports: raw })).toBe(`Something went wrong: http_400: ${raw}`);
  }, 60_000);

  it("a model's refusal tells others to rephrase, and only the owner to pick another model", async () => {
    const { code, message } = refusalError("refusal")!;
    const { sent } = await callerGets({ reports: message, code });
    expect(sent.filter((e) => e.type === "error")).toEqual([{ type: "error", message: REFUSED_TO_OTHERS }]);
    expect(await senderGets(STRANGER, { reports: message, code })).toBe(`Something went wrong: ${REFUSED_TO_OTHERS}`);
    expect(await senderGets(OWNER, { reports: message, code })).toBe(`Something went wrong: model_refusal: ${message}`);
  }, 60_000);

  it("a failure of the loop's own, with a path in it, is said to nobody else as it came", async () => {
    const breaks = "ENOSPC: no space left on device, open 'C:\\Users\\sam\\.lax\\ops\\turn.json'";
    const { sent } = await callerGets({ breaks });
    expect(sent.filter((e) => e.type === "error")).toEqual([{ type: "error", message: TROUBLE_TO_OTHERS }]);
    expect(await senderGets(STRANGER, { breaks })).toBe(`Something went wrong: ${TROUBLE_TO_OTHERS}`);
    expect(await senderGets(OWNER, { breaks })).toBe(`Something went wrong: worker_exception: ${breaks}`);
  }, 60_000);
});
