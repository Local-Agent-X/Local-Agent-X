import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../adapter-contract.js";
import type { Op } from "../../ops/types.js";
import { extractText } from "./content-extract.js";
import { ClosingWords } from "./closing-words.js";
import { runModelCall } from "./model-call.js";

const nudge = vi.hoisted(() => vi.fn((..._: unknown[]) => true));
vi.mock("./nudges.js", () => ({ appendNudgeAsUserMessage: nudge }));
const { redriveAnnouncedOnlyTurn } = await import("./empty-turn-termination.js");

const say = (delta: string) => ({ kind: "stream_chunk", body: { delta } }) as AdapterReport;
const search = { kind: "tool_observed", tool: "WebSearch", arguments: "{}" } as AdapterReport;
const PLAN = "I’ll search for the latest Node.js LTS version, then verify its release date.";
const ANSWER = "The latest Node.js LTS version is **v26.15.1**, released on December 17, 2026.";

let n = 0;
beforeEach(() => { nudge.mockClear(); });

/** Is the reply these reports make asked to go on? */
async function askedAgain(...reports: AdapterReport[]): Promise<boolean> {
  const op = { id: `op-closing-${n++}`, type: "chat_turn", lane: "interactive" } as unknown as Op;
  const text = reports.map((r) => (r.kind === "stream_chunk" ? (r.body as { delta: string }).delta : "")).join("");
  const adapter: Adapter = {
    name: "scripted", version: "0", abort: async () => {},
    runTurn: async (_: TurnInput, report: (r: AdapterReport) => void) => {
      for (const r of [...reports, { kind: "message_finalized", message: { role: "assistant", content: { text } } } as AdapterReport]) report(r);
      return { providerState: {} } as TurnResult;
    },
  };
  const outcome = await runModelCall(op, adapter, { opId: op.id, turnIdx: 0, messages: [], tools: [] }, 0, {
    emit: vi.fn(), publishStreamChunk: vi.fn(), extractText, readIdleTimeoutMs: () => 600_000,
    createIdleWatchdog: () => ({ noteActivity: vi.fn(), disarm: vi.fn() }),
  });
  if (outcome.kind !== "returned") throw new Error("expected a returned call");
  const { assistantText, closingText, toolCalls, observedTools } = outcome.call;
  return redriveAnnouncedOnlyTurn({ op, turnIdx: 0, assistantText: closingText ?? assistantText, toolCalls, observedTools });
}

describe("a plan said before a search that then ran", () => {
  it("is not a promise left open: the answer followed it", async () => {
    expect(await askedAgain(say(PLAN), search, say(`\n\n${ANSWER}`))).toBe(false);
    expect(nudge).not.toHaveBeenCalled();
  });
  it("a promise after the last search still is", async () => {
    expect(await askedAgain(say("Found two candidates."), search, say(`\n\nThe page is out of date. The next step is to check the release notes for the real date.`))).toBe(true);
  });
  it("and so is one with no search at all", async () => {
    expect(await askedAgain(say(`${PLAN} It will take a moment, and I have what I need.`))).toBe(true);
  });
});

describe("ClosingWords", () => {
  it("is unset with no tool, empty when the tool came last, and unset when nothing was streamed", () => {
    const words = new ClosingWords();
    words.heard({ delta: "one" });
    expect(words.text()).toBeUndefined();
    words.toolRan();
    expect(words.text()).toBe("");
    const silent = new ClosingWords();
    silent.toolRan();
    expect(silent.text()).toBeUndefined();
  });
  it("keeps its place when the adapter takes back later text, and gives it up when it cannot", () => {
    const words = new ClosingWords();
    words.heard({ delta: "plan. " }); words.toolRan(); words.heard({ delta: "answer <call>" });
    words.replaced("plan. answer");
    expect(words.text()).toBe("answer");
    words.replaced("other");
    expect(words.text()).toBeUndefined();
  });
});
