// A run that answers the owner (a spoken turn) keeps who wrote the message on its op
// row, so the gates read only their words while it runs, also once a stop has
// released the turn. The runner, the seeding and the op's log are the real ones.
import { expect, it, vi } from "vitest";
import type { Op } from "../../ops/types.js";
import { acquireTurn, isOpOfRunningTurn, releaseTurn } from "../../session/turn-lock.js";
import { ownerTypedPieces } from "../../tool-execution/unnamed-delete-gate.js";
import { opConversation } from "../session-conversation.js";

const mocks = vi.hoisted(() => ({ submitted: [] as Op[] }));

vi.mock("../middlewares/host.js", () => ({
  enableDefaultMiddlewareStack: vi.fn(),
  getActiveMiddlewareStack: () => [{ name: "stub" }],
}));
vi.mock("./register-adapter.js", () => ({
  resolveAgentProviderRuntime: vi.fn(async () => ({
    resolvedRuntime: { localModelCapabilityProfile: null },
    credential: { provider: "anthropic", credential: "oauth:test", source: "oauth" },
  })),
  registerProviderAdapter: vi.fn(async (op: Op) => {
    op.runtimeDescriptor = {
      kind: "delegated-op", adapter: "provider-exact",
      provider: "anthropic", credentialProvider: "anthropic", authSource: "oauth",
      model: "claude-opus-4-8", runtime: "anthropic",
      target: { kind: "provider-registry", endpointFingerprint: "0".repeat(64) },
      sessionId: "s", integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    } as unknown as Op["runtimeDescriptor"];
  }),
}));
vi.mock("./prompt.js", () => ({ prepareCanonicalAgentPrompt: vi.fn(async () => undefined), splitForChatThread: vi.fn(() => null) }));
vi.mock("./runtime-surface.js", () => ({
  buildAgentRuntimeSurface: vi.fn(() => ({ kind: "agent-runner" })),
  installOpToolRuntime: vi.fn(() => ({ dispose: vi.fn() })),
}));
vi.mock("./collect-result.js", () => ({
  collectMessages: vi.fn(() => []),
  mapStopReason: vi.fn(() => "end_turn"),
}));
vi.mock("../runtime-integrity.js", () => ({
  sealDelegatedRuntime: (_opId: string, descriptor: object) => ({
    ...descriptor, integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
  }),
}));
vi.mock("../runtime.js", () => ({
  unregisterToolDispatcherForOp: vi.fn(),
  unregisterToolsForOp: vi.fn(),
}));
vi.mock("../../committing-tool-check.js", () => ({ opCommittedWork: vi.fn(() => false) }));
vi.mock("../../ops/session-bridge.js", () => ({ trackOpForSession: vi.fn() }));
vi.mock("../control-api.js", () => ({
  opCancel: vi.fn(),
  subscribeOpStream: vi.fn(() => () => undefined),
  subscribeOpEvents: vi.fn((opId: string, listener: (event: unknown) => void) => {
    // The op "finishes" as soon as the runner is listening.
    queueMicrotask(() => listener({ type: "state_changed", opId, body: { from: "running", to: "succeeded" } }));
    return () => undefined;
  }),
}));
vi.mock("../index.js", () => ({
  canonicalLoopEntry: vi.fn((op: Op) => { mocks.submitted.push(op); }),
}));

import { runAgentViaCanonical } from "./run.js";

it.each([
  ["with a record", { who: "owner" as const, parts: ["I live in Rome"], heard: true as const }, ["I live in Rome"]],
  ["without one, as a worker's", undefined, ["Attached files:\n- Denver.pdf (3 bytes)\n\nI live in Rome"]],
])("%s", async (_name, sentBy, typed) => {
  mocks.submitted.length = 0;
  await runAgentViaCanonical("Attached files:\n- Denver.pdf (3 bytes)\n\nI live in Rome", [], {
    apiKey: "oauth:test", model: "claude-opus-4-8", provider: "anthropic", systemPrompt: "sys", tools: [], sessionId: "sess-sent-by",
    opType: "voice_turn", security: {}, toolPolicy: {}, threatEngine: {}, rbac: {}, callerRole: "operator", sentBy,
  } as never);
  expect(ownerTypedPieces({ priorMessages: opConversation(mocks.submitted[0].id), callContext: "local" }, "turn")).toEqual(typed);
});

it.each([["local", true], ["delegated", false]] as const)("a %s run in the chat's slot has the turn's op: %s", async (callContext, its) => {
  mocks.submitted.length = 0;
  const turn = new AbortController(), sessionId = "sess-turn-op";
  acquireTurn(sessionId, turn);
  await runAgentViaCanonical("hello", [], {
    apiKey: "oauth:test", model: "claude-opus-4-8", provider: "anthropic", systemPrompt: "sys", tools: [], sessionId,
    opType: "voice_turn", security: {}, toolPolicy: {}, threatEngine: {}, rbac: {}, callerRole: "operator", callContext, signal: turn.signal,
  } as never);
  expect(isOpOfRunningTurn(sessionId, mocks.submitted[0].id)).toBe(its);
  releaseTurn(sessionId);
});
