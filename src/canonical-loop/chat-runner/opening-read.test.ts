// The opening read ahead is the start of the request the chat's next message
// sends: same system text, same tools, and the message's rows begin with the
// rows that were read. Built by the code that seeds and sends the real turn,
// so the two cannot drift apart unnoticed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

vi.mock("../adapters/openai-compat/stream-once.js", () => ({ streamOnce: vi.fn(), applyToolCallTextFallback: vi.fn() }));
vi.mock("../../context-manager/model-windows.js", () => ({
  resolveContextWindow: vi.fn(() => ({ tokens: 630_784, provenance: "probed" as const })),
}));
vi.mock("../../providers/types.js", () => ({ markNoToolSupport: vi.fn() }));
vi.mock("../../providers/tool-capability-probe.js", () => ({ maybeVerifyToolSupport: vi.fn(), noteLiveToolCallEvidence: vi.fn() }));
const sentAhead: ProviderRequest[] = [];
vi.mock("../adapters/openai-compat/chat-transport.js", () => ({
  chatTransportName: async () => "openai-http",
  chatTransportFor: async () => ({
    async *stream(req: ProviderRequest) {
      sentAhead.push(req);
      yield { type: "usage", promptTokens: 9230, completionTokens: 1, cachedTokens: 40 };
      yield { type: "done", stopReason: "length" };
    },
  }),
}));

import type { ProviderRequest } from "../../providers/adapter/types.js";
import type { TurnInput } from "../adapter-contract.js";
import type { OpMessageRow } from "../types.js";
import type { StreamOnceResult } from "../adapters/openai-compat/types.js";
import { createOpenAICompatAdapter } from "../adapters/openai-compat.js";
import { streamOnce } from "../adapters/openai-compat/stream-once.js";
import { runAsModelCaller } from "../../local-runtimes/gpu-slots.js";
import { isServingChat } from "../../local-runtimes/residency.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";
import { conversationRows } from "../turn-loop/build-input.js";
import {
  _resetOpeningReadsForTests, checkOpeningReadAhead, hasOpeningBuilder, keepOpeningBuilder, openingNotReadAheadBecause, readOpeningAhead, readsOpeningAhead,
} from "./opening-read.js";
import { historySeedRows } from "./seed-messages.js";

const mockStream = vi.mocked(streamOnce);
const LOCAL = "http://127.0.0.1:11434/v1";
const TOOLS: TurnInput["tools"] = [{ name: "bash", description: "run a command", inputSchema: {} }, { name: "read", description: "read a file", inputSchema: {} }];

/** A chat as its next message replays it: an old turn with its result cleared, and the newest turn whole. */
function history(clearedStub = "[earlier tool result elided — bash, 9000 chars.]"): ChatCompletionMessageParam[] {
  return [
    { role: "user", content: "what is in the logs?" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{\"command\":\"cat logs\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: clearedStub },
    { role: "assistant", content: "Mostly timeouts." },
    { role: "user", content: "and the config?" },
    { role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: "{\"path\":\"config.json\"}" } }] },
    { role: "tool", tool_call_id: "c2", content: "{\"retries\": 3}" },
    { role: "assistant", content: "Three retries." },
  ] as ChatCompletionMessageParam[];
}

/** The rows the next message's op starts from: the history, the message, its recalled-context row. */
function nextTurnRows(cleanHistory: ChatCompletionMessageParam[]): OpMessageRow[] {
  const rows = historySeedRows("op-next", cleanHistory);
  const row = (role: OpMessageRow["role"], content: unknown, n: number): OpMessageRow =>
    ({ messageId: `m-${n}`, opId: "op-next", turnIdx: 0, seqInTurn: rows.length + n, role, content, createdAt: "" });
  return [...rows, row("user", { text: "raise it to five" }, 0), row("user", { text: "<recalled>the clock</recalled>", kind: "recall" }, 1)];
}

const adapterFor = (onFirstRequest?: (req: ProviderRequest) => void) =>
  createOpenAICompatAdapter({ model: "muse-glimmer-1.5:30b", baseURL: LOCAL, apiKey: "ollama", systemPrompt: "the chat's head", sessionId: "chat-1", onFirstRequest });

/** The adapter the chat's last turn ran on, after a round with the session's tools. */
async function lastTurnsAdapter() {
  const adapter = adapterFor();
  await adapter.runTurn({ opId: "op-last", turnIdx: 0, messages: conversationRows(historySeedRows("op-last", history().slice(0, 5))), tools: TOOLS }, () => {});
  mockStream.mockClear();
  return adapter;
}

/** The first request of the next message's turn, on an adapter of its own. */
async function nextMessagesRequest(cleanHistory = history(), tools = TOOLS, onFirstRequest?: (req: ProviderRequest) => void): Promise<ProviderRequest> {
  await adapterFor(onFirstRequest).runTurn({ opId: "op-next", turnIdx: 0, messages: conversationRows(nextTurnRows(cleanHistory)), tools }, () => {});
  return mockStream.mock.calls.at(-1)![0];
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown[];

beforeEach(() => {
  vi.clearAllMocks();
  sentAhead.length = 0;
  _resetOpeningReadsForTests();
  mockStream.mockResolvedValue({ assembledText: "ok", assembledThinking: "", pendingToolCalls: [], firstError: null, providerStop: "stop", usagePromptTokens: 10, usageCompletionTokens: 1, interruptedByInject: false } as StreamOnceResult);
});

describe("which chats are read ahead", () => {
  it("decides every provider: a model on this machine is, a billed one says why not", () => {
    for (const provider of PROVIDER_IDS) {
      const why = openingNotReadAheadBecause(provider);
      expect(readsOpeningAhead(provider, LOCAL), provider).toBe(why === null);
      if (why !== null) expect(why.length, provider).toBeGreaterThan(0);
      // No provider is read ahead at an endpoint that is not on this machine or its network.
      expect(readsOpeningAhead(provider, "https://api.example.com/v1"), provider).toBe(false);
    }
    expect(PROVIDER_IDS.filter((p) => openingNotReadAheadBecause(p) === null)).toEqual(["local", "custom"]);
  });
});

describe("the opening request", () => {
  it("is nothing before the adapter has run a turn", () => {
    expect(adapterFor().openingRequest([], new AbortController().signal)).toBeNull();
  });

  it("is the start of the request the next message sends, for one token", async () => {
    const adapter = await lastTurnsAdapter();
    const signal = new AbortController().signal;
    const opening = adapter.openingRequest(conversationRows(historySeedRows("ahead", history())), signal)!;
    const real = await nextMessagesRequest();

    expect(opening.systemPrompt).toBe(real.systemPrompt);
    expect(plain(opening.tools)).toEqual(plain(real.tools));
    expect(opening.model).toBe(real.model);
    expect(opening.temperature).toBe(real.temperature);
    expect(opening.reasoningEffort).toBe(real.reasoningEffort);
    expect(real.messages.length).toBeGreaterThan(opening.messages.length);
    expect(plain(real.messages.slice(0, opening.messages.length))).toEqual(plain(opening.messages));
    expect(opening.maxTokens).toBe(1);
    expect(opening.signal).toBe(signal);
    expect(opening.toolChoice).toBeUndefined();
  });
});

describe("reading a chat's next opening ahead", () => {
  it("does nothing for a chat with no builder", async () => {
    expect(hasOpeningBuilder("chat-1")).toBe(false);
    expect(await readOpeningAhead("chat-1", history(), new AbortController().signal)).toBeNull();
    expect(sentAhead).toEqual([]);
  });

  it("sends the opening as the chat, and gives the GPU back", async () => {
    keepOpeningBuilder("chat-1", await lastTurnsAdapter());
    const read = await readOpeningAhead("chat-1", history(), new AbortController().signal);
    expect(read).toMatchObject({ model: "muse-glimmer-1.5:30b", promptTokens: 9230, cachedTokens: 40 });
    expect(sentAhead).toHaveLength(1);
    expect(sentAhead[0].maxTokens).toBe(1);
    expect(isServingChat("muse-glimmer-1.5:30b")).toBe(false);
  });

  it("the message that follows extends it, and the check says so once", async () => {
    keepOpeningBuilder("chat-1", await lastTurnsAdapter());
    await readOpeningAhead("chat-1", history(), new AbortController().signal);
    const said: Array<string | null> = [];
    const check = (req: ProviderRequest) => { said.push(checkOpeningReadAhead("chat-1", req)); };
    await runAsModelCaller("chat", () => nextMessagesRequest(history(), TOOLS, check));
    await runAsModelCaller("chat", () => nextMessagesRequest(history(), TOOLS, check));
    expect(said).toEqual(["", null]);
  });

  it("the check names what moved: an earlier row, the tool list", async () => {
    const adapter = await lastTurnsAdapter();
    keepOpeningBuilder("chat-1", adapter);
    const said: Array<string | null> = [];
    const check = (req: ProviderRequest) => { said.push(checkOpeningReadAhead("chat-1", req)); };

    await readOpeningAhead("chat-1", history(), new AbortController().signal);
    await runAsModelCaller("chat", () => nextMessagesRequest(history("[cleared differently]"), TOOLS, check));
    await readOpeningAhead("chat-1", history(), new AbortController().signal);
    await runAsModelCaller("chat", () => nextMessagesRequest(history(), [...TOOLS, { name: "write", description: "", inputSchema: {} }], check));

    expect(said[0]).toMatch(/^row \d+ of \d+ differs \(tool\)$/);
    expect(said[1]).toBe("the tool list changed");
  });

  it("a worker's request under the chat's id is not what was read ahead", async () => {
    keepOpeningBuilder("chat-1", await lastTurnsAdapter());
    await readOpeningAhead("chat-1", history(), new AbortController().signal);
    const real = await nextMessagesRequest();
    expect(runAsModelCaller("work", () => checkOpeningReadAhead("chat-1", real))).toBeNull();
    expect(runAsModelCaller("chat", () => checkOpeningReadAhead("chat-1", real))).toBe("");
  });
});
