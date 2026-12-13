import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../ops/types.js";
import type { ToolCallContext } from "./context.js";
import { claimClashGate, recordWrittenClaims, _resetClaimClashGateForTest } from "./claim-clash-gate.js";
import { recordClaims, _resetWorkClaimsForTest, _setWorkClaimsForTest } from "../agency/work-claims.js";
import { postNote, _resetHandoverNotesForTest, _setHandoverNotesForTest } from "../agency/handover-notes.js";
import { locateInRepo } from "../agency/repo-locate.js";

let main: string;
let wt: string;
const ops = new Map<string, Partial<Op>>();
const live = () => new Date(Date.now() + 60_000).toISOString();

function ctxFor(sessionId: string, operationId: string, path: string): ToolCallContext {
  return {
    tc: { id: "t1", name: "write", arguments: "{}" },
    args: { path, content: "x" },
    sessionId, operationId,
  } as unknown as ToolCallContext;
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "lax-clash-"));
  main = join(root, "repo");
  mkdirSync(join(main, ".git", "worktrees", "wt1"), { recursive: true });
  writeFileSync(join(main, ".git", "worktrees", "wt1", "commondir"), "../..\n");
  wt = join(root, "wt1");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt1")}\n`);
  ops.clear();
  ops.set("op-other", { id: "op-other", lane: "interactive", status: "running", task: "Rework the voice pipeline", canonical: { leaseExpiresAt: live() } as Op["canonical"] });
  ops.set("op-me", { id: "op-me", lane: "interactive", status: "running", task: "fix tests", canonical: { leaseExpiresAt: live() } as Op["canonical"] });
  _resetClaimClashGateForTest();
  _setWorkClaimsForTest({ dir: join(root, "holders"), readOp: (id) => (ops.get(id) as Op) ?? null });
  _setHandoverNotesForTest({ dir: join(root, "notes") });
  recordClaims({ sessionId: "chat-other", opId: "op-other", paths: [join(main, "src", "stt.ts")], source: "written", displayName: "Voice chat" });
});
afterEach(() => { _resetWorkClaimsForTest(); _resetHandoverNotesForTest(); });

// Shop Helper, 2026-11-28: a build's paused worker had written thirteen files
// in the chunk's folder; its retry, in that same folder, was asked about each,
// and with nobody watching each ask went to the owner's inbox and phone.
describe("two workers of one build", () => {
  const worker = (id: string, status: string): Partial<Op> =>
    ({ id, lane: "build", status, task: "Chunk 1/10: Project skeleton", contextPack: { routing: { buildWorker: true } } } as unknown as Partial<Op>);
  beforeEach(() => {
    ops.set("op-w1", worker("op-w1", "paused"));
    ops.set("op-w2", worker("op-w2", "running"));
    recordClaims({ sessionId: "agent-w1", opId: "op-w1", paths: [join(wt, "src", "main.tsx")], source: "written", displayName: "agent-w1" });
  });

  it("in the same folder: the retry writes its predecessor's file with no question and no note", async () => {
    const ctx = ctxFor("agent-w2", "op-w2", join(wt, "src", "main.tsx"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toBeUndefined();
    expect(ctx.coordinationNote).toBeUndefined();
  });

  it("in different checkouts: a note, never a question", async () => {
    const ctx = ctxFor("agent-w2", "op-w2", join(main, "src", "main.tsx"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toBeUndefined();
    expect(ctx.coordinationNote).toContain("`src/main.tsx` is also being changed by");
  });

  it("a chat that is not part of the build is still asked", async () => {
    const ctx = ctxFor("chat-me", "op-me", join(wt, "src", "main.tsx"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toMatch(/is changing `src\/main.tsx` in this same folder/);
  });
});

// Shop Helper, 2026-11-29: two break-it agents wrote probes in the finished
// app's folder side by side; the second one's write went to the owner's inbox.
describe("a build's reviewers", () => {
  const agent = (id: string, routing: Record<string, boolean>): Partial<Op> =>
    ({ id, lane: "agent", status: "running", task: id, contextPack: { routing } } as unknown as Partial<Op>);
  beforeEach(() => {
    ops.set("op-breaker-1", agent("op-breaker-1", { buildReviewer: true }));
    ops.set("op-breaker-2", agent("op-breaker-2", { buildReviewer: true }));
    ops.set("op-builder", agent("op-builder", { buildWorker: true }));
    recordClaims({ sessionId: "agent-b1", opId: "op-breaker-1", paths: [join(wt, ".skeptic", "vitest.config.ts")], source: "written", displayName: "Break it (quality)" });
  });

  it("two break-it agents in one folder: no question", async () => {
    const ctx = ctxFor("agent-b2", "op-breaker-2", join(wt, ".skeptic", "vitest.config.ts"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toBeUndefined();
  });

  it("a builder and a reviewer of the build: no question", async () => {
    const ctx = ctxFor("agent-w", "op-builder", join(wt, ".skeptic", "vitest.config.ts"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toBeUndefined();
  });

  it("a chat that is not part of the build is still asked", async () => {
    const ctx = ctxFor("chat-me", "op-me", join(wt, ".skeptic", "vitest.config.ts"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toMatch(/in this same folder/);
  });
});

describe("writing a file another live agent is changing", () => {
  it("in another checkout: runs, with a note naming them, their task and their latest note", async () => {
    postNote({ sessionId: "chat-other", displayName: "Voice chat", repoKey: locateInRepo(join(main, "x"))!.repoKey, paths: ["src/stt.ts"], text: "moved VAD threshold to 0.6", kind: "agent" });
    const ctx = ctxFor("agent-1", "op-me", join(wt, "src", "stt.ts"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toBeUndefined();
    expect(ctx.coordinationNote).toContain("`src/stt.ts` is also being changed by **Voice chat** (chat, working now)");
    expect(ctx.coordinationNote).toContain("Rework the voice pipeline");
    expect(ctx.coordinationNote).toContain('"moved VAD threshold to 0.6"');
    expect(ctx.coordinationNote).toContain("work_note");
  });

  it("in the same folder: asks the user, naming who and why", async () => {
    const ctx = ctxFor("chat-me", "op-me", join(main, "src", "stt.ts"));
    await claimClashGate(ctx);
    expect(ctx.policyApprovalReason).toMatch(/Voice chat \(chat, working now\) is changing `src\/stt.ts` in this same folder/);
    expect(ctx.policyApprovalReason).toContain("overwrite their unfinished edit");
  });

  it("asks once per turn: after the write went through, the next write there only notes", async () => {
    const first = ctxFor("chat-me", "op-me", join(main, "src", "stt.ts"));
    await claimClashGate(first);
    await recordWrittenClaims(first, { content: "ok" });
    const second = ctxFor("chat-me", "op-me", join(main, "src", "stt.ts"));
    await claimClashGate(second);
    expect(second.policyApprovalReason).toBeUndefined();
    expect(second.coordinationNote).toBeUndefined();
  });

  it("says nothing for a file nobody else claims, and records the writer's own claim", async () => {
    const ctx = ctxFor("chat-me", "op-me", join(main, "src", "other.ts"));
    await claimClashGate(ctx);
    expect(ctx.coordinationNote).toBeUndefined();
    await recordWrittenClaims(ctx, { content: "ok" });
    const theirs = ctxFor("chat-other", "op-other", join(main, "src", "other.ts"));
    await claimClashGate(theirs);
    expect(theirs.policyApprovalReason).toMatch(/is changing `src\/other.ts`/);
  });

  it("a failed write claims nothing", async () => {
    const ctx = ctxFor("chat-me", "op-me", join(main, "src", "fail.ts"));
    await recordWrittenClaims(ctx, { content: "no", isError: true });
    const theirs = ctxFor("chat-other", "op-other", join(main, "src", "fail.ts"));
    await claimClashGate(theirs);
    expect(theirs.coordinationNote).toBeUndefined();
  });
});
