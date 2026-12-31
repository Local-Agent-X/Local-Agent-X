// When a chat's next opening is read by its local model: as a turn ends, and
// again after side work replaced the chat's prompt in a one-slot runtime; and
// when it is given up: the moment a turn starts on a local model.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

const loop = vi.hoisted(() => ({ builder: true, reads: [] as Array<{ sessionId: string; rows: unknown; signal: AbortSignal }>, finish: [] as Array<() => void> }));
const local = vi.hoisted(() => ({ slots: 1, serving: false, history: [{ role: "user", content: "hi" }] as unknown[] | null }));

vi.mock("../../canonical-loop/public/opening-read.js", () => ({
  hasOpeningBuilder: () => loop.builder,
  readOpeningAhead: (sessionId: string, rows: unknown, signal: AbortSignal) => {
    loop.reads.push({ sessionId, rows, signal });
    return new Promise((resolve) => loop.finish.push(() => resolve({ model: "muse", promptTokens: 1, cachedTokens: 0, ms: 5 })));
  },
}));
vi.mock("./turn-history.js", () => ({ nextTurnHistory: async () => local.history }));
vi.mock("../../local-runtimes/local-runtime-slots.js", () => ({ slotsForModel: async () => local.slots }));
vi.mock("../../local-runtimes/residency.js", async (original) => ({ ...(await original<object>()), isServingChat: () => local.serving }));

import { sideCallEnded } from "../../local-runtimes/conversation-quiet.js";
import { _resetOpeningsForTests, openingsMakeWay, READ_AGAIN_AFTER_MS, readOpeningWhileIdle } from "./opening-while-idle.js";

const session = (id = "chat-1") => ({ id, messages: [{ role: "user", content: "hi" }] as ChatCompletionMessageParam[], compactionCheckpoint: undefined });
const MUSE = { provider: "local", model: "muse-glimmer-1.5:30b" };
const settle = () => vi.advanceTimersByTimeAsync(0);
/** The read in flight ends. */
const finishRead = async () => { loop.finish.splice(0).forEach((done) => done()); await settle(); };

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(loop, { builder: true, reads: [], finish: [] });
  Object.assign(local, { slots: 1, serving: false, history: [{ role: "user", content: "hi" }] });
});
afterEach(() => { _resetOpeningsForTests(); vi.useRealTimers(); });

describe("as a turn ends", () => {
  it("the model reads the conversation the next message will replay, at once", async () => {
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    expect(loop.reads).toHaveLength(1);
    expect(loop.reads[0]).toMatchObject({ sessionId: "chat-1", rows: local.history });
  });

  it("nothing is read for a chat with no builder: a cloud model's", async () => {
    loop.builder = false;
    readOpeningWhileIdle(session(), { provider: "anthropic", model: "claude-opus-5-6" });
    await settle();
    expect(loop.reads).toEqual([]);
  });

  it("nothing is read when the next message folds the chat under a new summary first", async () => {
    local.history = null;
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    expect(loop.reads).toEqual([]);
  });
});

describe("a turn starting", () => {
  it("on a local model gives the read up, and it is not picked up again", async () => {
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    openingsMakeWay({ provider: "local", model: "another:7b" });
    expect(loop.reads[0].signal.aborted).toBe(true);
    sideCallEnded(MUSE.model);
    await vi.advanceTimersByTimeAsync(READ_AGAIN_AFTER_MS * 2);
    expect(loop.reads).toHaveLength(1);
  });

  it.each(["anthropic", "anthropic-api", "codex", "openai", "xai", "gemini", "ollama-cloud"])("on %s takes neither the GPU nor the prompt: the read goes on", async (provider) => {
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    openingsMakeWay({ provider, model: "a-cloud-model" });
    expect(loop.reads[0].signal.aborted).toBe(false);
  });
});

describe("after side work on the chat's model", () => {
  it("the opening is read again, once for a run of side calls", async () => {
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    await finishRead();
    sideCallEnded(MUSE.model);
    await vi.advanceTimersByTimeAsync(READ_AGAIN_AFTER_MS - 1);
    sideCallEnded(MUSE.model);
    await vi.advanceTimersByTimeAsync(READ_AGAIN_AFTER_MS - 1);
    expect(loop.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(loop.reads).toHaveLength(2);
    expect(loop.reads[1].sessionId).toBe("chat-1");
  });

  it("not on a runtime with a slot of its own for the chat", async () => {
    local.slots = 2;
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    await finishRead();
    sideCallEnded(MUSE.model);
    await vi.advanceTimersByTimeAsync(READ_AGAIN_AFTER_MS);
    expect(loop.reads).toHaveLength(1);
  });

  it("not while the model is serving a chat request", async () => {
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    await finishRead();
    local.serving = true;
    sideCallEnded(MUSE.model);
    await vi.advanceTimersByTimeAsync(READ_AGAIN_AFTER_MS);
    expect(loop.reads).toHaveLength(1);
  });

  it("not for another model's side call", async () => {
    readOpeningWhileIdle(session(), MUSE);
    await settle();
    await finishRead();
    sideCallEnded("qwen3:8b");
    await vi.advanceTimersByTimeAsync(READ_AGAIN_AFTER_MS);
    expect(loop.reads).toHaveLength(1);
  });

  it("the chat that ended a turn on the model last is the one read", async () => {
    readOpeningWhileIdle(session("chat-1"), MUSE);
    await settle();
    readOpeningWhileIdle(session("chat-2"), MUSE);
    await settle();
    expect(loop.reads[0].signal.aborted).toBe(true);
    await finishRead();
    sideCallEnded(MUSE.model);
    await vi.advanceTimersByTimeAsync(READ_AGAIN_AFTER_MS);
    expect(loop.reads.map((r) => r.sessionId)).toEqual(["chat-1", "chat-2", "chat-2"]);
  });
});
