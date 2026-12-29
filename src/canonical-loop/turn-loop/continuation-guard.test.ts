import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../ops/op-store.js", () => ({
  readOp: vi.fn(() => ({ id: "op-1", type: "chat_turn" })),
}));
const injects = vi.hoisted(() => ({ pending: false }));
vi.mock("../../agent-loop/inject-queue.js", () => ({
  hasInjects: vi.fn(() => injects.pending),
  opConsumesInjects: vi.fn(() => true),
}));
vi.mock("../../ops/session-bridge.js", () => ({ getSessionForOp: vi.fn(() => "s-1") }));

const { continuationVetoedTerminal } = await import("./continuation-guard.js");
const { consumeNudgeBudget } = await import("./nudge-budget.js");
const { _resetMiddlewareStates } = await import("../middlewares/state.js");
import type { Op } from "../../ops/types.js";
import type { MiddlewareDirective } from "./types.js";

const op = { id: "op-1", type: "chat_turn" } as Op;
const nudge = (firedBy: string): MiddlewareDirective =>
  ({ kind: "nudge", next: "carry-on", reason: firedBy, firedBy, message: "check your work" });
const spendChatBudget = () => {
  for (let i = 0; i < 4; i++) consumeNudgeBudget("op-1", { name: "tool-failure-summary", reason: "x", outcome: "nudge" });
};

beforeEach(() => {
  _resetMiddlewareStates();
  injects.pending = false;
});

describe("continuationVetoedTerminal", () => {
  it("keeps the turn open for a nudge the budget will write", () => {
    expect(continuationVetoedTerminal(op, nudge("verify-gate"), false, [])).toBe(true);
  });

  // Ollama chat, 2026-12-10: the reply was written, "verify-gate" then
  // "open-steps" fired with the chat budget already spent. Each kept the turn
  // open, each nudge was refused after commit, so the model was called again on
  // a history ending in its own reply: it invented a question, and the next
  // call carried two assistant messages in a row and the server answered 400.
  it("lets the turn end when the budget will refuse the nudge", () => {
    spendChatBudget();
    expect(continuationVetoedTerminal(op, nudge("verify-gate"), false, [])).toBe(false);
    expect(continuationVetoedTerminal(op, nudge("open-steps"), false, [])).toBe(false);
  });

  it("still keeps it open for a guard the budget never refuses", () => {
    spendChatBudget();
    expect(continuationVetoedTerminal(op, nudge("loop-detection"), false, [])).toBe(true);
  });

  it("still keeps it open when a failure nudge was written or a user message is queued", () => {
    spendChatBudget();
    expect(continuationVetoedTerminal(op, nudge("open-steps"), true, [])).toBe(true);
    injects.pending = true;
    const fires: unknown[] = [];
    expect(continuationVetoedTerminal(op, nudge("open-steps"), false, fires as never)).toBe(true);
    expect(fires).toHaveLength(1);
  });
});
