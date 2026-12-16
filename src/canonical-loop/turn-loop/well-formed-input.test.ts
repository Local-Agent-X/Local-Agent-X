import { describe, expect, it, vi } from "vitest";
import { adapterSystemPrompt, wellFormedDeep, wellFormedTurnInput } from "./well-formed-input.js";
import { runModelCall } from "./model-call.js";
import { extractText } from "./content-extract.js";
import type { Adapter, TurnInput, TurnResult } from "../adapter-contract.js";
import type { Op } from "../../ops/types.js";

// A button label cut at 80 code units, after the first half of "🔥".
const CUT = "W 16 ✓ Today \ud83d";
const REPAIRED = "W 16 ✓ Today \uFFFD";

describe("wellFormedDeep", () => {
  it("turns a lone high or low surrogate into U+FFFD and keeps whole emoji", () => {
    expect(wellFormedDeep(CUT)).toBe(REPAIRED);
    expect(wellFormedDeep("\ude00 tail")).toBe("\uFFFD tail");
    expect(wellFormedDeep("streak 🔥")).toBe("streak 🔥");
  });

  it("repairs strings at any depth and copies only the path that changed", () => {
    const clean = { role: "user", content: { text: "fine" } };
    const value = [clean, { role: "tool", content: [{ type: "text", text: CUT }] }];
    const out = wellFormedDeep(value);
    expect(out).not.toBe(value);
    expect(out[0]).toBe(clean);
    expect(out[1]).toEqual({ role: "tool", content: [{ type: "text", text: REPAIRED }] });
    expect(value[1]).toEqual({ role: "tool", content: [{ type: "text", text: CUT }] });
  });

  it("returns the same object when nothing needs repair", () => {
    const value = { a: ["x", { b: "🔥" }], n: 3, flag: true, none: null };
    expect(wellFormedDeep(value)).toBe(value);
  });

  it("serializes to JSON a strict parser accepts", () => {
    expect(JSON.stringify(CUT)).toContain("\\ud83d\"");
    expect(JSON.stringify(wellFormedDeep(CUT))).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
  });
});

describe("the turn's model call", () => {
  it("hands the adapter well-formed history and tools, and leaves the committed input as it was", async () => {
    const input: TurnInput = {
      opId: "op-wf", turnIdx: 3,
      messages: [{ messageId: "t1", role: "tool_result", content: { toolCallId: "c1", text: CUT } } as unknown as TurnInput["messages"][number]],
      tools: [{ name: "browser", description: `label ${CUT}`, inputSchema: { type: "object" } }],
    };
    let seen: TurnInput | undefined;
    const adapter: Adapter = {
      name: "capture", version: "0",
      runTurn: vi.fn(async (i: TurnInput) => { seen = i; return { providerState: {} } as TurnResult; }),
      abort: vi.fn(async () => {}),
    };
    const deps = {
      emit: vi.fn(), publishStreamChunk: vi.fn(),
      createIdleWatchdog: vi.fn(() => ({ noteActivity: vi.fn(), disarm: vi.fn() })),
      readIdleTimeoutMs: vi.fn(() => 600000), extractText,
    };
    await runModelCall({ id: "op-wf" } as unknown as Op, adapter, input, 3, deps);

    expect(JSON.stringify(seen)).not.toMatch(/\\ud[89ab][0-9a-f]{2}"/i);
    expect((seen!.messages[0].content as { text: string }).text).toBe(REPAIRED);
    expect(seen!.tools[0].description).toBe(`label ${REPAIRED}`);
    expect((input.messages[0].content as { text: string }).text).toBe(CUT);
  });

  it("passes a clean input through unchanged", () => {
    const input: TurnInput = { opId: "op", turnIdx: 0, messages: [], tools: [] };
    expect(wellFormedTurnInput(input)).toBe(input);
  });
});

describe("adapterSystemPrompt", () => {
  it("repairs the prompt and keeps the default for an adapter given none", () => {
    expect(adapterSystemPrompt(CUT)).toBe(REPAIRED);
    expect(adapterSystemPrompt(undefined)).toBe("You are a helpful assistant.");
  });
});
