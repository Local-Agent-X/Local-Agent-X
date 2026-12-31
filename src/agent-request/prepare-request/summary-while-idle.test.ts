// The next summary, written between turns: on every provider, out of the way of
// a turn on the ones that serve a request at a time.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";
import { writesAheadMidTask } from "../../context-manager/prepared-summary.js";

const state = vi.hoisted(() => ({ summarizer: { provider: "anthropic", apiKey: "k", model: "m" } as { provider: string; apiKey: string; model: string } | null }));
const summarize = vi.hoisted(() => vi.fn<(m: unknown[], opts: { signal?: AbortSignal }) => Promise<string | null>>());
const quiet = vi.hoisted(() => vi.fn<(model: string, slots: number, signal?: AbortSignal) => Promise<number>>(async () => 0));

vi.mock("../../context-manager/compaction.js", () => ({ summarizeOldMessages: summarize }));
vi.mock("../../context-manager/model-windows.js", () => ({ resolveContextWindow: () => ({ tokens: 20_000, provenance: "exact" }) }));
vi.mock("../../context-manager/effective-window.js", () => ({ effectiveContextWindow: () => 20_000 }));
vi.mock("../../local-runtimes/window-settle.js", () => ({ settleLocalModelWindow: async () => null }));
vi.mock("../../local-runtimes/local-runtime-slots.js", () => ({ slotsForModel: async () => 1 }));
vi.mock("../../local-runtimes/conversation-quiet.js", () => ({ runAsSideWork: <T>(fn: () => T) => fn(), whenConversationQuiet: quiet }));
vi.mock("../../providers/resolve-provider-context.js", () => ({ resolveProviderContext: async () => state.summarizer }));
vi.mock("../../canonical-loop/index.js", () => ({ getSessionBaselineTokens: () => null }));

const { summariesMakeWay, writeSummaryWhileIdle } = await import("./summary-while-idle.js");
const { turnHistory } = await import("./turn-history.js");
const { isCompacting } = await import("../../session/compaction-hold.js");

const chat = (n: number) => Array.from({ length: n }, (_, i) =>
  ({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"x".repeat(1_000)}` } as ChatCompletionMessageParam));
const NEAR = 47; // ~13.6k tokens: past 12.75k, under the 15k fold line
const OVER = 55;

let n = 0;
let id = "";
beforeEach(() => {
  summariesMakeWay();
  id = `idle-${n++}`;
  state.summarizer = { provider: "anthropic", apiKey: "k", model: "m" };
  summarize.mockReset();
  summarize.mockResolvedValue("written while idle");
  quiet.mockReset();
  quiet.mockResolvedValue(0);
});

const ended = (provider: string, rows = chat(NEAR)) => {
  state.summarizer = { provider, apiKey: "k", model: "m" };
  writeSummaryWhileIdle({ id, messages: rows }, { provider, model: "m" });
};
const nextTurn = (provider: string) => turnHistory({ sessionMessages: chat(OVER), sessionId: id }, { provider, model: "m" });
const written = () => vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
const untilAborted = () => summarize.mockImplementationOnce((_m, { signal }) =>
  new Promise((resolve) => signal!.addEventListener("abort", () => resolve(null), { once: true })));

describe("the summary written while a chat is idle", () => {
  it.each(PROVIDER_IDS)("%s: the next message over the line finds it ready", async (provider) => {
    ended(provider);
    await written();
    await new Promise((resolve) => setImmediate(resolve));
    expect(isCompacting(id)).toBe(false);
    summariesMakeWay();
    const out = await nextTurn(provider);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(out.newCheckpoint?.summary).toBe("written while idle");
  });

  it.each(PROVIDER_IDS)("%s: a turn that starts while it is being written", async (provider) => {
    untilAborted();
    ended(provider);
    await written();
    expect(isCompacting(id)).toBe(false);
    const { signal } = summarize.mock.calls[0][1];
    summariesMakeWay();
    expect(signal!.aborted, "given up only where it would stand in the way").toBe(!writesAheadMidTask(provider));
  });

  it("a local chat's turn does not wait for the one it stopped, and compacts as before", async () => {
    untilAborted();
    ended("local");
    await written();
    summariesMakeWay();
    const out = await nextTurn("local");
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(out.newCheckpoint?.summary).toBe("written while idle");
  });

  it("on a local model it waits for the conversation to go quiet, and a turn ends that wait with nothing sent", async () => {
    let held: AbortSignal | undefined;
    quiet.mockImplementationOnce((_model, _slots, signal) => new Promise((resolve) => {
      held = signal;
      signal!.addEventListener("abort", () => resolve(0), { once: true });
    }));
    ended("local");
    await vi.waitFor(() => expect(held).toBeDefined());
    summariesMakeWay();
    await new Promise((resolve) => setImmediate(resolve));
    expect(held!.aborted).toBe(true);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("a turn that starts before anything is known of the models stops it too", async () => {
    ended("local");
    summariesMakeWay();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarize).not.toHaveBeenCalled();
  });

  it("a hosted chat whose summaries run on a local model gives way as a local one does", async () => {
    untilAborted();
    state.summarizer = { provider: "local", apiKey: "k", model: "qwen" };
    writeSummaryWhileIdle({ id, messages: chat(NEAR) }, { provider: "anthropic", model: "m" });
    await written();
    expect(quiet).toHaveBeenCalledWith("qwen", 1, expect.any(AbortSignal));
    summariesMakeWay();
    expect(summarize.mock.calls[0][1].signal!.aborted).toBe(true);
  });

  it("a short chat, and one with no model to summarize on, start nothing", async () => {
    ended("anthropic", chat(10));
    id += "-b";
    state.summarizer = null;
    writeSummaryWhileIdle({ id, messages: chat(NEAR) }, { provider: "anthropic", model: "m" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summarize).not.toHaveBeenCalled();
  });
});
