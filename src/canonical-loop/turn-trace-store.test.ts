// The per-turn trace artifact: written once beside the turn record, gzipped,
// stamped with the run id, readable back, switchable off, and never able to
// throw into the commit path that calls it.
import { mkdtempSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeAll, afterEach } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-trace-store-"));

const { publishTurnTrace, readTurnTrace, resolveRunId } = await import("./turn-trace-store.js");
const { opTurnTracePath, opTurnsDir } = await import("./schema.js");
type TurnTrace = import("./adapter-contract.js").TurnTrace;

function trace(text = "ok"): TurnTrace {
  return {
    model: "qwen3:8b",
    baseURL: "http://127.0.0.1:11434/v1",
    request: { systemPrompt: "sys", messages: [{ role: "user", content: "hi" }], tools: [{ name: "read_file" }], temperature: 0.7 },
    response: { rawText: text, text, thinking: "", toolCalls: [], stopReason: "stop", usage: { promptTokens: 12, completionTokens: 2, cachedTokens: 0 }, error: null },
    timing: { startedAt: "2026-09-19T00:00:00.000Z", endedAt: "2026-09-19T00:00:01.000Z", modelMs: 1000 },
  };
}

let n = 0;
const opId = () => `op_trace_test_${process.pid}_${n++}`;

beforeAll(() => { delete process.env.LAX_TRACE_TURNS; delete process.env.LAX_RUN_ID; });
afterEach(() => { delete process.env.LAX_TRACE_TURNS; delete process.env.LAX_RUN_ID; });

describe("turn trace store", () => {
  it("writes the gzipped artifact beside the turn record and reads it back with its stamps", () => {
    const id = opId();
    expect(publishTurnTrace(id, 3, trace())).toBe(true);
    expect(existsSync(opTurnTracePath(id, 3))).toBe(true);
    const back = readTurnTrace(id, 3);
    expect(back?.schemaVersion).toBe(3);
    expect(back?.opId).toBe(id);
    expect(back?.turnIdx).toBe(3);
    expect(back?.runId).toBe(resolveRunId());
    expect(back?.request.systemPrompt).toBe("sys");
    expect(back?.response.usage?.promptTokens).toBe(12);
    // No stage file left behind.
    expect(readdirSync(opTurnsDir(id)).filter((f) => f.endsWith(".stage"))).toHaveLength(0);
  });

  it("stamps the declared profile when the model has one, null otherwise", () => {
    const id = opId();
    publishTurnTrace(id, 0, trace());
    const withProfile = readTurnTrace(id, 0);
    expect(withProfile?.profileId).toBe("qwen3:8b");
    expect(withProfile?.profileHash).toMatch(/^[0-9a-f]{12}$/);
    publishTurnTrace(id, 1, { ...trace(), model: "nobody:99b" });
    expect(readTurnTrace(id, 1)?.profileId).toBeNull();
  });

  it("never matches the turn reader's `.json` filter", () => {
    const id = opId();
    publishTurnTrace(id, 0, trace());
    expect(readdirSync(opTurnsDir(id)).filter((f) => f.endsWith(".json"))).toHaveLength(0);
  });

  it("publishes once: a second write for the same turn is a no-op", () => {
    const id = opId();
    expect(publishTurnTrace(id, 1, trace("first"))).toBe(true);
    expect(publishTurnTrace(id, 1, trace("second"))).toBe(false);
    expect(readTurnTrace(id, 1)?.response.text).toBe("first");
  });

  it("LAX_RUN_ID stamps the run; LAX_TRACE_TURNS=0 writes nothing", () => {
    process.env.LAX_RUN_ID = "run-eval-42";
    const id = opId();
    publishTurnTrace(id, 0, trace());
    expect(readTurnTrace(id, 0)?.runId).toBe("run-eval-42");

    process.env.LAX_TRACE_TURNS = "0";
    const off = opId();
    expect(publishTurnTrace(off, 0, trace())).toBe(false);
    expect(existsSync(opTurnTracePath(off, 0))).toBe(false);
    expect(readTurnTrace(off, 0)).toBeNull();
  });

  describe("history stored once", () => {
    const row = (i: number) => ({ role: i % 2 ? "assistant" : "user", content: `row ${i} ${"x".repeat(200)}` });
    const withRows = (rows: unknown[]): TurnTrace => ({ ...trace(), request: { ...trace().request, messages: rows } });
    const stored = (id: string, idx: number) =>
      JSON.parse(gunzipSync(readFileSync(opTurnTracePath(id, idx))).toString("utf8")) as { request: { messages: unknown[]; messagesFrom?: unknown } };

    it("a step stores only the rows it added, and reads back whole", () => {
      const id = opId();
      const h0 = [row(0)], h1 = [...h0, row(1), row(2)], h2 = [...h1, row(3), row(4)];
      publishTurnTrace(id, 0, withRows(h0));
      publishTurnTrace(id, 1, withRows(h1));
      publishTurnTrace(id, 2, withRows(h2));
      expect(stored(id, 2).request.messages).toEqual([row(3), row(4)]);
      expect(stored(id, 2).request.messagesFrom).toEqual({ turnIdx: 1, count: 3 });
      expect(readTurnTrace(id, 2)?.request.messages).toEqual(h2);
      expect(readTurnTrace(id, 2)?.request.messagesFrom).toBeUndefined();
      expect(readTurnTrace(id, 1)?.request.messages).toEqual(h1);
    });

    it("keeps the shared rows only up to the first one that changed", () => {
      const id = opId();
      const h0 = [row(0), row(1), { role: "user", content: "digest v1" }];
      const h1 = [row(0), row(1), { role: "user", content: "digest v2" }, row(3)];
      publishTurnTrace(id, 0, withRows(h0));
      publishTurnTrace(id, 1, withRows(h1));
      expect(stored(id, 1).request.messagesFrom).toEqual({ turnIdx: 0, count: 2 });
      expect(readTurnTrace(id, 1)?.request.messages).toEqual(h1);
    });

    it("stores a history whole when nothing is shared (after a compaction)", () => {
      const id = opId();
      publishTurnTrace(id, 0, withRows([row(0), row(1)]));
      publishTurnTrace(id, 1, withRows([{ role: "user", content: "summary" }, row(2)]));
      expect(stored(id, 1).request.messagesFrom).toBeUndefined();
    });

    it("says the history is partial when the trace holding its start is gone", () => {
      const id = opId();
      publishTurnTrace(id, 0, withRows([row(0)]));
      publishTurnTrace(id, 1, withRows([row(0), row(1)]));
      rmSync(opTurnTracePath(id, 0));
      const back = readTurnTrace(id, 1);
      expect(back?.request.messages).toEqual([row(1)]);
      expect(back?.request.messagesFrom).toEqual({ turnIdx: 0, count: 1 });
    });
  });

  // The owner, 2026-12-30, on the traces that were half the op store: keep the
  // history, "yes shrink", and "automatically every chat so it saves small
  // moving forward".
  describe("the prompt and the tool list stored once", () => {
    const PROMPT = `You are the agent. ${"rule ".repeat(4000)}`;
    const TOOLS = Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, description: `does thing ${i} ${"d".repeat(300)}`, parameters: { type: "object", properties: { path: { type: "string" } } } }));
    const step = (over: Partial<TurnTrace["request"]> = {}): TurnTrace =>
      ({ ...trace(), request: { ...trace().request, systemPrompt: PROMPT, tools: TOOLS, ...over } });
    type Stored = { schemaVersion: number; request: { systemPrompt: string; tools: unknown[]; systemPromptFrom?: number; toolsFrom?: number } };
    const stored = (id: string, idx: number) => JSON.parse(gunzipSync(readFileSync(opTurnTracePath(id, idx))).toString("utf8")) as Stored;
    const bytes = (id: string, idx: number) => readFileSync(opTurnTracePath(id, idx)).length;

    it("a step that sent the same prompt and tools names the step that holds them, and reads back whole", () => {
      const id = opId();
      for (const idx of [0, 1, 2]) publishTurnTrace(id, idx, step());
      expect(stored(id, 0).request).toMatchObject({ systemPrompt: PROMPT, tools: TOOLS });
      expect(stored(id, 0).request.systemPromptFrom).toBeUndefined();
      for (const idx of [1, 2]) {
        // Always the step that holds it whole, never the step before: one read puts it back.
        expect(stored(id, idx).request).toMatchObject({ systemPrompt: "", systemPromptFrom: 0, tools: [], toolsFrom: 0 });
        const back = readTurnTrace(id, idx);
        expect(back?.request.systemPrompt).toBe(PROMPT);
        expect(back?.request.tools).toEqual(TOOLS);
        expect(back?.request.systemPromptFrom).toBeUndefined();
        expect(back?.request.toolsFrom).toBeUndefined();
      }
      expect(bytes(id, 1)).toBeLessThan(bytes(id, 0) / 2);
    });

    it("stores a prompt or a tool list again when it changes, each on its own", () => {
      const id = opId();
      const fewer = TOOLS.slice(0, 12);
      publishTurnTrace(id, 0, step());
      publishTurnTrace(id, 1, step({ systemPrompt: `${PROMPT} One more rule.` }));
      publishTurnTrace(id, 2, step({ systemPrompt: `${PROMPT} One more rule.`, tools: fewer }));
      publishTurnTrace(id, 3, step({ systemPrompt: `${PROMPT} One more rule.`, tools: fewer }));
      expect(stored(id, 1).request).toMatchObject({ systemPrompt: `${PROMPT} One more rule.`, tools: [], toolsFrom: 0 });
      expect(stored(id, 1).request.systemPromptFrom).toBeUndefined();
      expect(stored(id, 2).request).toMatchObject({ systemPrompt: "", systemPromptFrom: 1, tools: fewer });
      expect(stored(id, 2).request.toolsFrom).toBeUndefined();
      expect(stored(id, 3).request).toMatchObject({ systemPromptFrom: 1, toolsFrom: 2 });
      for (const [idx, prompt, tools] of [[0, PROMPT, TOOLS], [1, `${PROMPT} One more rule.`, TOOLS], [3, `${PROMPT} One more rule.`, fewer]] as const) {
        expect(readTurnTrace(id, idx)?.request.systemPrompt).toBe(prompt);
        expect(readTurnTrace(id, idx)?.request.tools).toEqual(tools);
      }
    });

    it("goes back to an earlier prompt by storing it again, never by naming a step it has passed", () => {
      const id = opId();
      publishTurnTrace(id, 0, step());
      publishTurnTrace(id, 1, step({ systemPrompt: "another prompt" }));
      publishTurnTrace(id, 2, step());
      expect(stored(id, 2).request.systemPrompt).toBe(PROMPT);
      expect(readTurnTrace(id, 2)?.request.systemPrompt).toBe(PROMPT);
    });

    it("keeps one run's prompt out of another's", () => {
      const a = opId(), b = opId();
      publishTurnTrace(a, 0, step());
      publishTurnTrace(b, 1, step());
      expect(stored(b, 1).request.systemPrompt).toBe(PROMPT);
      expect(stored(b, 1).request.systemPromptFrom).toBeUndefined();
    });

    it("stores an empty prompt and an empty tool list as they are", () => {
      const id = opId();
      publishTurnTrace(id, 0, step({ systemPrompt: "", tools: [] }));
      publishTurnTrace(id, 1, step({ systemPrompt: "", tools: [] }));
      expect(stored(id, 1).request.systemPromptFrom).toBeUndefined();
      expect(stored(id, 1).request.toolsFrom).toBeUndefined();
      expect(readTurnTrace(id, 1)?.request).toMatchObject({ systemPrompt: "", tools: [] });
    });

    it("says which part is missing when the trace holding it is gone", () => {
      const id = opId();
      publishTurnTrace(id, 0, step());
      publishTurnTrace(id, 1, step());
      rmSync(opTurnTracePath(id, 0));
      const back = readTurnTrace(id, 1);
      expect(back?.request).toMatchObject({ systemPrompt: "", systemPromptFrom: 0, tools: [], toolsFrom: 0 });
    });

    it("still reads a trace written before, whole as it was stored", () => {
      const id = opId();
      publishTurnTrace(id, 0, step());
      const old = stored(id, 0);
      expect(old.request.systemPromptFrom).toBeUndefined();
      expect(readTurnTrace(id, 0)?.request).toMatchObject({ systemPrompt: PROMPT, tools: TOOLS });
    });
  });

  it("a trace that cannot be written is dropped, not thrown", () => {
    // An op id that is not a valid directory name on any platform.
    expect(() => publishTurnTrace("bad\0id", 0, trace())).not.toThrow();
  });
});
