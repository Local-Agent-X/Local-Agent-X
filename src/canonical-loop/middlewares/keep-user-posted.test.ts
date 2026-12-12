// A long chat run with no reply text asks the model to tell the user where
// things stand (2026-12-10: 25 steps and 13 minutes of tool cards, no word).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepUserPostedMiddleware, KEEP_USER_POSTED } from "./keep-user-posted.js";
import { makeCanonicalLoopContext } from "./ctx.test-helper.js";
import { getDefaultMiddlewareStack } from "./registry.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";
import type { ToolCall } from "../contract-types.js";

let seq = 0;
const call = { id: "tc", name: "bash", arguments: {} } as unknown as ToolCall;

function step(opId: string, opts: { text?: string; calls?: number; type?: string; provider?: string } = {}) {
  const ctx = makeCanonicalLoopContext({
    op: { id: opId, type: opts.type ?? "chat_turn", lane: "interactive" },
    provider: opts.provider ?? "local",
    assistantContent: opts.text ?? "",
    toolCalls: Array.from({ length: opts.calls ?? 1 }, () => call),
  });
  if (keepUserPostedMiddleware.when && !keepUserPostedMiddleware.when(ctx)) return { kind: "skipped" };
  return keepUserPostedMiddleware.afterToolExecution!(ctx) as { kind: string; message?: string; reason?: string };
}

/** A model call's context, as afterModelCall sees it (before tools run). */
function modelStep(opId: string, opts: { text?: string; calls?: number; provider?: string } = {}) {
  return makeCanonicalLoopContext({
    op: { id: opId, type: "chat_turn", lane: "interactive" },
    provider: opts.provider ?? "local",
    assistantContent: opts.text ?? "",
    toolCalls: Array.from({ length: opts.calls ?? 1 }, () => call),
  });
}

const after = (ctx: ReturnType<typeof modelStep>) =>
  keepUserPostedMiddleware.afterModelCall!(ctx) as { kind: string };

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-10T21:10:00Z")); });
afterEach(() => vi.useRealTimers());

describe("keep-user-posted", () => {
  it("asks for a word after eight quiet steps, on every provider", () => {
    for (const provider of PROVIDER_IDS) {
      const op = `op-posted-${++seq}`;
      for (let i = 0; i < 7; i++) expect(step(op, { provider }).kind).toBe("continue");
      const r = step(op, { provider });
      expect(r.kind, provider).toBe("nudge");
      expect(r.reason).toBe(KEEP_USER_POSTED);
      expect(r.message).toContain("8 steps");
      expect(r.message).toContain("anything that failed or needs them");
    }
  });

  it("asks sooner when a few slow steps pass in silence", () => {
    const op = `op-posted-${++seq}`;
    step(op);
    vi.advanceTimersByTime(60_000);
    expect(step(op).kind).toBe("continue");
    vi.advanceTimersByTime(40_000);
    const r = step(op);
    expect(r.kind).toBe("nudge");
    expect(r.message).toContain("3 steps");
  });

  it("a reply line resets the count, and so does the note itself", () => {
    const op = `op-posted-${++seq}`;
    for (let i = 0; i < 7; i++) step(op);
    expect(step(op, { text: "Torch is in; downloading FLUX now (12 GB)." }).kind).toBe("continue");
    for (let i = 0; i < 7; i++) expect(step(op).kind).toBe("continue");
    expect(step(op).kind).toBe("nudge");
    for (let i = 0; i < 7; i++) expect(step(op).kind).toBe("continue");
  });

  it("never asks on a turn with no tool calls, so it never adds a model call", () => {
    const op = `op-posted-${++seq}`;
    for (let i = 0; i < 20; i++) expect(step(op, { calls: 0 }).kind).toBe("continue");
  });

  it("stops asking after eight notes on one run", () => {
    const op = `op-posted-${++seq}`;
    let fires = 0;
    for (let i = 0; i < 200; i++) if (step(op).kind === "nudge") fires++;
    expect(fires).toBe(8);
  });

  it("is for chat turns only: not voice, not a background worker", () => {
    for (const type of ["voice_turn", "agent_spawn", "app_build"]) {
      const op = `op-posted-${++seq}`;
      for (let i = 0; i < 12; i++) expect(step(op, { type }).kind).toBe("skipped");
    }
  });

  // 2026-12-11: two notes, each answered with more tool calls and no word.
  it("the step after a note runs no tools until it says something, on every provider", () => {
    for (const provider of PROVIDER_IDS) {
      const op = `op-posted-${++seq}`;
      for (let i = 0; i < 8; i++) step(op, { provider });
      const ctx = modelStep(op, { provider, calls: 2 });
      const r = keepUserPostedMiddleware.afterModelCall!(ctx) as { kind: string; skipToolDispatch?: boolean; message?: string };
      expect([provider, r.kind, r.skipToolDispatch]).toEqual([provider, "nudge", true]);
      expect(r.message).toContain("were not run");
      expect(ctx.toolCalls).toHaveLength(0);
    }
  });

  it("holds back one step per note, then lets a silent model go rather than loop", () => {
    const op = `op-posted-${++seq}`;
    for (let i = 0; i < 8; i++) step(op);
    expect(after(modelStep(op)).kind).toBe("nudge");
    expect(after(modelStep(op)).kind).toBe("continue");
  });

  it("a step that writes the update keeps its calls", () => {
    const op = `op-posted-${++seq}`;
    for (let i = 0; i < 8; i++) step(op);
    const ctx = modelStep(op, { text: "Merged the four branches; tests are still running.", calls: 1 });
    expect(after(ctx).kind).toBe("continue");
    expect(ctx.toolCalls).toHaveLength(1);
  });

  it("holds back nothing when no note is owed", () => {
    const op = `op-posted-${++seq}`;
    for (let i = 0; i < 5; i++) expect(after(modelStep(op)).kind).toBe("continue");
  });

  it("sits last in the stack, so a guard with evidence speaks first", () => {
    const names = getDefaultMiddlewareStack().map((m) => m.name);
    expect(names[names.length - 1]).toBe(KEEP_USER_POSTED);
  });
});
