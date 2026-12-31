// The trace viewer reads only the op store: operation.json, the turn rows and
// the gzipped trace artifacts. It lists ops with their measured numbers, shows
// one op turn by turn, and names where two ops' prompts stop agreeing.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeAll } from "vitest";

const data = mkdtempSync(join(tmpdir(), "lax-trace-viewer-"));
process.env.LAX_DATA_DIR = data;

const { publishTurnTrace } = await import("../src/canonical-loop/turn-trace-store.js");
const viewer = await import("../scripts/lax-trace.mjs");

function seedOp(id: string, systemPrompt: string, tools: string[], turns: Array<{ in: number; cached: number; ttft: number }>) {
  const dir = join(data, "operations", id);
  mkdirSync(join(dir, "op-turns"), { recursive: true });
  writeFileSync(join(dir, "operation.json"), JSON.stringify({ id, type: "chat_turn", status: "completed", createdAt: `2026-09-19T00:00:0${turns.length}.000Z` }));
  turns.forEach((t, idx) => {
    writeFileSync(join(dir, "op-turns", `${idx}.json`), JSON.stringify({
      turn: {
        turnIdx: idx, modelMs: 500, terminalReason: idx === turns.length - 1 ? "done" : null,
        toolCallSummary: idx === 0 ? [{ tool: "read_file", resultStatus: "ok" }] : [],
        providerState: { providerPayload: { model: "qwen3:8b", stopReason: "stop", usageInputTokens: t.in, usageOutputTokens: 20, promptCachedTokens: t.cached, ttftMs: t.ttft } },
      },
    }));
    publishTurnTrace(id, idx, {
      model: "qwen3:8b",
      request: { systemPrompt, messages: [{ role: "user", content: "hi" }], tools: tools.map((name) => ({ name })) },
      response: { rawText: "ok", text: "ok", thinking: "hmm", toolCalls: [], stopReason: "stop", usage: { promptTokens: t.in, completionTokens: 20, cachedTokens: t.cached }, ttftMs: t.ttft, error: null },
      timing: { startedAt: "2026-09-19T00:00:00.000Z", endedAt: "2026-09-19T00:00:00.500Z", modelMs: 500 },
    });
  });
}

beforeAll(() => {
  seedOp("op_chat_turn_aaaa1111", "You are LAX. Be brief.", ["read_file", "bash"], [{ in: 17_000, cached: 0, ttft: 1500 }, { in: 17_100, cached: 16_900, ttft: 100 }]);
  seedOp("op_chat_turn_bbbb2222", "You are LAX. Be brief. Today is Friday.", ["read_file", "bash", "glob"], [{ in: 23_000, cached: 1, ttft: 2500 }]);
  seedOp("op_chat_turn_cccc1111", "You are LAX.", ["bash"], [{ in: 1_000, cached: 0, ttft: 200 }]);
});

describe("lax-trace viewer", () => {
  it("lists ops with tokens, cache, first-token latency and trace coverage", () => {
    const rows = viewer.listOps(data).map(viewer.summarizeOp);
    const a = rows.find((r: { op: string }) => r.op.endsWith("aaaa1111"));
    expect(a).toMatchObject({ turns: 2, traced: 2, tokIn: 34_100, cached: 16_900, ttftAvgMs: 800, tools: 1, model: "qwen3:8b" });
  });

  it("resolves an op by suffix and shows its turns", () => {
    const entry = viewer.resolveOp(data, "aaaa1111");
    expect(entry.id).toBe("op_chat_turn_aaaa1111");
    const rows = viewer.turnRows(entry);
    expect(rows[1]).toMatchObject({ turn: 1, cached: 16_900, ttftMs: 100, promptTools: 2, thinkChars: 3 });
    const text = viewer.renderTurn(entry.turns[0]);
    expect(text).toContain("2 tools [read_file,bash]");
    expect(text).toContain("17000 in / 20 out / 0 cached");
  });

  it("names where two ops' prompts diverge", () => {
    const a = viewer.resolveOp(data, "aaaa1111"), b = viewer.resolveOp(data, "bbbb2222");
    const d = viewer.firstDivergence(a, b);
    expect(d).toContain("diverges at char 22");
    expect(d).toContain("only in B: [glob]");
  });

  // The store keeps only the rows a step added; the viewer and the engine each
  // put the history back together, and must agree on it.
  it("rebuilds a step's whole history exactly as the engine's reader does", async () => {
    const { readTurnTrace } = await import("../src/canonical-loop/turn-trace-store.js");
    const id = "op_chat_turn_dddd3333";
    const rows = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `row ${i}` }));
    const dir = join(data, "operations", id);
    mkdirSync(join(dir, "op-turns"), { recursive: true });
    writeFileSync(join(dir, "operation.json"), JSON.stringify({ id, type: "chat_turn", status: "completed", createdAt: "2026-09-19T00:00:09.000Z" }));
    [2, 4, 6].forEach((n, idx) => {
      writeFileSync(join(dir, "op-turns", `${idx}.json`), JSON.stringify({ turn: { turnIdx: idx } }));
      publishTurnTrace(id, idx, {
        model: "claude-opus-5-5",
        request: { systemPrompt: "s", messages: rows.slice(0, n), tools: [] },
        response: { rawText: "", text: "", thinking: "", toolCalls: [], error: null },
        timing: { startedAt: "2026-09-19T00:00:00.000Z", endedAt: "2026-09-19T00:00:00.500Z", modelMs: 500 },
      });
    });
    const turns = viewer.resolveOp(data, "dddd3333").turns;
    for (const t of turns) {
      expect(t.trace.request.messages).toEqual(readTurnTrace(id, t.idx)?.request.messages);
      expect(t.trace.request.messagesFrom).toBeUndefined();
    }
    expect(turns[2].trace.request.messages).toEqual(rows);
    expect(viewer.renderTurn(turns[2])).toContain("6 messages");
  });

  // The store keeps the system prompt and the tool list on the step that first
  // sent them; the viewer puts them back exactly as the engine's reader does.
  it("puts a step's prompt and tool list back exactly as the engine's reader does", async () => {
    const { readTurnTrace } = await import("../src/canonical-loop/turn-trace-store.js");
    const id = "op_chat_turn_eeee4444";
    const dir = join(data, "operations", id);
    mkdirSync(join(dir, "op-turns"), { recursive: true });
    writeFileSync(join(dir, "operation.json"), JSON.stringify({ id, type: "chat_turn", status: "completed", createdAt: "2026-09-19T00:00:10.000Z" }));
    const prompts = ["first prompt", "first prompt", "second prompt", "second prompt"];
    const tools = [[{ name: "read" }, { name: "bash" }], [{ name: "read" }, { name: "bash" }], [{ name: "read" }, { name: "bash" }], [{ name: "read" }]];
    prompts.forEach((systemPrompt, idx) => {
      writeFileSync(join(dir, "op-turns", `${idx}.json`), JSON.stringify({ turn: { turnIdx: idx } }));
      publishTurnTrace(id, idx, {
        model: "claude-opus-5-5",
        request: { systemPrompt, messages: [{ role: "user", content: "hi" }], tools: tools[idx] },
        response: { rawText: "", text: "", thinking: "", toolCalls: [], error: null },
        timing: { startedAt: "2026-09-19T00:00:00.000Z", endedAt: "2026-09-19T00:00:00.500Z", modelMs: 500 },
      });
    });
    // Read one step at a time too, as the replay scripts do, not only the whole op.
    expect(viewer.readTraceFile(join(dir, "op-turns"), 3).request).toMatchObject({ systemPrompt: "second prompt", tools: [{ name: "read" }] });
    const turns = viewer.resolveOp(data, "eeee4444").turns;
    turns.forEach((t: { idx: number; trace: { request: Record<string, unknown> } }) => {
      const engine = readTurnTrace(id, t.idx)?.request;
      expect(t.trace.request.systemPrompt).toBe(prompts[t.idx]);
      expect(t.trace.request.tools).toEqual(tools[t.idx]);
      expect(t.trace.request.systemPrompt).toBe(engine?.systemPrompt);
      expect(t.trace.request.tools).toEqual(engine?.tools);
      expect(t.trace.request.systemPromptFrom).toBeUndefined();
      expect(t.trace.request.toolsFrom).toBeUndefined();
    });
    expect(viewer.renderTurn(turns[3])).toContain("1 tools [read]");
    expect(viewer.renderTurn(turns[3])).not.toContain("MISSING");
  });

  it("says a prompt is missing when the trace holding it is gone", () => {
    const id = "op_chat_turn_ffff5555";
    const dir = join(data, "operations", id, "op-turns");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(data, "operations", id, "operation.json"), JSON.stringify({ id, type: "chat_turn", status: "completed", createdAt: "2026-09-19T00:00:11.000Z" }));
    for (const idx of [0, 1]) {
      writeFileSync(join(dir, `${idx}.json`), JSON.stringify({ turn: { turnIdx: idx } }));
      publishTurnTrace(id, idx, {
        model: "claude-opus-5-5",
        request: { systemPrompt: "the prompt", messages: [{ role: "user", content: `hi ${idx}` }], tools: [{ name: "read" }] },
        response: { rawText: "", text: "", thinking: "", toolCalls: [], error: null },
        timing: { startedAt: "2026-09-19T00:00:00.000Z", endedAt: "2026-09-19T00:00:00.500Z", modelMs: 500 },
      });
    }
    rmSync(join(dir, "0.trace.json.gz"));
    const shown = viewer.renderTurn(viewer.resolveOp(data, "ffff5555").turns[1]);
    expect(shown).toContain("system prompt MISSING: the trace holding it (turn 0) is gone");
    expect(shown).toContain("tool list MISSING: the trace holding it (turn 0) is gone");
  });

  it("refuses an ambiguous suffix and names both candidates", () => {
    expect(() => viewer.resolveOp(data, "1111")).toThrow(/ambiguous.*aaaa1111.*cccc1111|ambiguous.*cccc1111.*aaaa1111/);
    expect(() => viewer.resolveOp(data, "zzzz")).toThrow(/no op matches/);
  });
});
