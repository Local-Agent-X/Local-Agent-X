/**
 * Orphaned-ActiveChat net for the delegation ack turn (2026-07-13 audit,
 * skeptic round 2). runDelegationHandoff calls ctx.chatWs.startChat directly;
 * a throw after it (runAgentViaCanonical, saveSession) propagates to the
 * orchestrator's catch, whose emitTurnError is broadcast-only — the entry's
 * done flag stays false and the entry leaks (stale replay buffer, startChat
 * overwrite warnings, immortal heartbeat). The handoff's own catch must
 * terminate ITS entry via the identity-guarded failChatIfCurrent (token =
 * the startChat return's abort controller) and rethrow; on the happy path
 * the terminal done goes through wsChat.onEvent, so the net never fires.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import type { ServerEvent } from "../../types.js";
import {
  createPromptTelemetry,
  measurePromptSection,
  type PromptTelemetry,
} from "../../prompt-telemetry.js";
import { renderPromptSection, type RenderedPromptSection } from "../../context/system-prompt-builder.js";
import type { Op } from "../../ops/types.js";
import { messageProvenance } from "../../memory/session-message-provenance.js";

const { runAgentViaCanonical, canonicalLoopEntry, storedOps } = vi.hoisted(() => ({
  runAgentViaCanonical: vi.fn(async () => ({
    messages: [] as unknown[],
    usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
  })),
  canonicalLoopEntry: vi.fn((op: { id: string }) => storedOps.set(op.id, op)),
  storedOps: new Map<string, unknown>(),
}));
vi.mock("../../canonical-loop/index.js", () => ({
  runAgentViaCanonical,
  canonicalLoopEntry,
}));
vi.mock("../../ops/op-store.js", () => ({
  newOpId: vi.fn(() => "op_freeform_test"),
  readOp: vi.fn((id: string) => storedOps.get(id) ?? null),
  tryWithOpLock: vi.fn((_id: string, fn: () => unknown) => ({ acquired: true, value: fn() })),
}));
const { buildContextPack, resolveCredential } = vi.hoisted(() => ({
  buildContextPack: vi.fn(async () => ({})),
  resolveCredential: vi.fn(async () => ({ provider: "anthropic", credential: "oauth:test", source: "oauth" })),
}));
vi.mock("../../ops/context-pack-builder.js", () => ({ buildContextPack }));
vi.mock("../../auth/resolve.js", () => ({ resolveCredential }));
vi.mock("../../ops/heartbeat.js", () => ({ getRetryPolicy: vi.fn(() => ({})) }));
vi.mock("../../ops/session-bridge.js", () => ({ trackOpForSession: vi.fn() }));
vi.mock("../../routing/index.js", () => ({ linkDecisionToOpId: vi.fn() }));
vi.mock("../../threat/threat-engine.js", () => ({
  ThreatEngine: class { constructor(_dataDir: string, _sessionId: string) {} },
}));
vi.mock("../../providers/sanitize.js", () => ({
  stripEphemeralMessages: vi.fn((m: unknown[]) => m),
}));

import { runDelegationHandoff } from "./delegation-handoff.js";

const SESSION = "sess-delegation-net";

afterEach(() => {
  vi.clearAllMocks();
  storedOps.clear();
});

function makeCtx() {
  const abort = new AbortController();
  const wsOnEvent = vi.fn((_ev: ServerEvent) => {});
  const ctx = {
    dataDir: "/tmp",
    security: {},
    toolPolicy: {},
    rbac: {},
    saveSession: vi.fn(),
    setActiveOnEvent: vi.fn(),
    chatWs: {
      startChat: vi.fn(() => ({ abort, onEvent: wsOnEvent })),
      failChatIfCurrent: vi.fn((_sid: string, _token: AbortController, _msg: string) => true),
    },
  };
  return { ctx, abort, wsOnEvent };
}

function makeArgs(ctx: unknown) {
  return {
    message: "build me a thing",
    sessionId: SESSION,
    prepared: {
      apiKey: "k", model: "grok", provider: "xai",
      systemPrompt: "sys", cleanHistory: [] as unknown[],
      renderedPromptSections: [renderPromptSection({
        id: "core", label: "Core", type: "static", policy: "required", spentOn: "system_prompt", text: "sys",
      })],
      promptTelemetry: createPromptTelemetry({
        profile: "full", provider: "xai", model: "grok", prompt: "sys",
        tools: [], allToolCount: 0, historyMessageCount: 0,
        sections: [measurePromptSection("core", "static", "sys")],
      }),
    },
    ctx: ctx as never,
    session: { messages: [] as unknown[], updatedAt: 0 },
    requestRole: "operator" as const,
    sseSink: null,
    line: { stillWanted: vi.fn(), running: vi.fn() },
  };
}

describe("delegation-handoff orphaned-ActiveChat net", () => {
  it("terminates its OWN entry (token-guarded) and rethrows when the ack turn dies", async () => {
    runAgentViaCanonical.mockRejectedValueOnce(new Error("provider died mid-ack"));
    const { ctx, abort } = makeCtx();

    await expect(runDelegationHandoff(makeArgs(ctx) as never)).rejects.toThrow("provider died mid-ack");

    // Identity-guarded terminate with THIS turn's startChat token and no
    // extra error bubble (the orchestrator's emitTurnError owns that).
    expect(ctx.chatWs.failChatIfCurrent).toHaveBeenCalledTimes(1);
    expect(ctx.chatWs.failChatIfCurrent).toHaveBeenCalledWith(SESSION, abort, "");
  });

  it("appends this turn to the stored conversation instead of replacing it with the run's compacted view", async () => {
    const { ctx } = makeCtx();
    const args = makeArgs(ctx);
    const older = [
      { role: "user", content: "first, long ago" },
      { role: "assistant", content: "answered" },
      { role: "user", content: "recent" },
      { role: "assistant", content: "recent answer" },
    ];
    args.session.messages = [...older];
    // The run saw a compacted history: the checkpoint summary and the tail.
    args.prepared.cleanHistory = [{ role: "system", content: "[checkpoint] summary of the first exchange" }, ...older.slice(2)];
    runAgentViaCanonical.mockResolvedValueOnce({
      messages: [
        { role: "system", content: "sys" },
        ...args.prepared.cleanHistory,
        { role: "user", content: "build me a thing" },
        { role: "assistant", content: "Handed to a worker." },
      ],
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    });

    await runDelegationHandoff({ ...args, clientMessageId: "cid-1", ctx: { ...ctx, chatWs: { ...ctx.chatWs, emit: vi.fn() } } } as never);

    // The id it was sent under stays with the message, not on it.
    expect(messageProvenance(args.session.messages[older.length] as object)?.sentIds).toEqual({ clientMessageId: "cid-1" });
    expect(args.session.messages).toEqual([
      ...older,
      { role: "user", content: "build me a thing" },
      { role: "assistant", content: "Handed to a worker." },
    ]);
  });

  it("happy path: done reaches wsChat.onEvent and the net never fires", async () => {
    const { ctx, wsOnEvent } = makeCtx();

    const result = await runDelegationHandoff(makeArgs(ctx) as never);

    expect(result).toEqual({ onEventInstalled: true, doneEmitted: true });
    // The terminal done flowed through the entry's own onEvent — in the real
    // manager this marks the entry done, so no net is needed (and it would
    // no-op anyway).
    const doneCalls = wsOnEvent.mock.calls.filter(([ev]) => ev.type === "done");
    expect(doneCalls).toHaveLength(1);
    expect(ctx.chatWs.failChatIfCurrent).not.toHaveBeenCalled();
  });

  it("passes content-free final prompt telemetry to the canonical ack operation", async () => {
    const { ctx } = makeCtx();

    await runDelegationHandoff(makeArgs(ctx) as never);

    const calls = runAgentViaCanonical.mock.calls as unknown as Array<[
      string,
      unknown[],
      { systemPrompt: string; promptTelemetry: PromptTelemetry; renderedPromptSections: RenderedPromptSection[] },
    ]>;
    const options = calls.at(-1)![2];
    expect(options.promptTelemetry.characters).toBe(options.systemPrompt.length);
    expect(options.promptTelemetry.loadedToolCount).toBe(0);
    expect(options.promptTelemetry.sections.at(-1)?.id).toBe("delegation-ack");
    expect(options.renderedPromptSections.at(-1)).toMatchObject({
      id: "delegation-ack",
      policy: "required",
    });
    expect(JSON.stringify(options.promptTelemetry)).not.toContain("op_freeform_test");
    expect(JSON.stringify(options.promptTelemetry)).not.toContain("build me a thing");
  });

  it("reuses one deterministic background op for a repeated ingress key", async () => {
    const { ctx } = makeCtx();
    const args = { ...makeArgs(ctx), ingressKey: "op_inbound_receipt" };

    await runDelegationHandoff(args as never);
    await runDelegationHandoff(args as never);

    expect(canonicalLoopEntry).toHaveBeenCalledTimes(1);
    expect(canonicalLoopEntry.mock.calls[0][0].id).toMatch(/^op_freeform_inbound_/);
    expect((canonicalLoopEntry.mock.calls[0][0] as Op).sessionId).toBe(args.sessionId);
  });

  // The delegated freeform op registers no per-op adapter — it rides the lane
  // default (the Anthropic adapter, server/canonical-loop-bootstrap.ts). Its
  // pack must carry THAT credential's source: cost-recording.ts books the
  // ledger row under routing.authSource and checkpoint-stop.ts judges the
  // spend ceiling by it; undefined bills as real spend. The chat's own
  // provider here is xai, so `prepared.authSource` would be the wrong answer.
  it("stamps the lane-default (anthropic) credential source onto the delegated op's pack", async () => {
    const { ctx } = makeCtx();

    await runDelegationHandoff(makeArgs(ctx) as never);

    expect(resolveCredential).toHaveBeenCalledWith("anthropic");
    expect(buildContextPack).toHaveBeenCalledWith(expect.objectContaining({ lane: "build", authSource: "oauth" }));
  });

  // A message someone else sent hands off someone else's work: the worker's op
  // says who, so the gates that decide by who asked refuse it what they would
  // refuse the turn (ops/op-starter.ts). The owner's hand-off carries nothing.
  it("stamps the worker's op with who sent the message, when it was not the owner", async () => {
    const { ctx } = makeCtx();
    await runDelegationHandoff({ ...makeArgs(ctx), startedBy: { who: "other", by: "Agent X on Office PC" } } as never);
    await runDelegationHandoff({ ...makeArgs(ctx), startedBy: { who: "owner" } } as never);
    const ops = canonicalLoopEntry.mock.calls.map((call) => call[0] as Op);
    expect(ops[0].startedBy).toEqual({ who: "other", by: "Agent X on Office PC" });
    expect(ops[1].startedBy).toBeUndefined();
  });

  it("hands nothing to a worker once the owner's Stop has ended the message, and says it runs once a worker has it", async () => {
    const { ctx } = makeCtx();
    const args = makeArgs(ctx);
    const handedOff = vi.fn();
    // The Stop comes in the last wait before the hand-off.
    buildContextPack.mockImplementationOnce(async () => { args.line.stillWanted.mockImplementation(() => { throw new Error("stopped"); }); return {}; });
    await expect(runDelegationHandoff({ ...args, handedOff } as never)).rejects.toThrow("stopped");
    expect(canonicalLoopEntry).not.toHaveBeenCalled();
    expect(handedOff).not.toHaveBeenCalled();
    expect(args.line.running).not.toHaveBeenCalled();
    expect(ctx.chatWs.startChat).not.toHaveBeenCalled();
    const next = makeArgs(ctx);
    await runDelegationHandoff(next as never);
    expect(next.line.running).toHaveBeenCalledTimes(1);
  });

  // A caller's turn names the worker as the op it ran as before the worker
  // can launch: the count of the caller's day reads that, so the ask is not
  // counted twice, and after a restart its task is settled from the worker.
  it("names the worker's op to the turn before the op is queued", async () => {
    const { ctx } = makeCtx();
    const order: string[] = [];
    canonicalLoopEntry.mockImplementationOnce((op: { id: string }) => { order.push(`queued ${op.id}`); return storedOps.set(op.id, op); });
    await runDelegationHandoff({ ...makeArgs(ctx), handedOff: (opId: string) => order.push(`named ${opId}`) } as never);
    expect(order).toEqual(["named op_freeform_test", "queued op_freeform_test"]);
  });
});
