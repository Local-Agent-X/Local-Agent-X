import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { getRuntimeConfig } from "../config.js";
import { writeOp } from "../ops/op-store.js";
import { appendCanonicalEvent, appendOpMessage } from "./store.js";
import { trackOpForSession, listOpsForSession, setSessionBroadcaster, setSessionPersister } from "../ops/session-bridge.js";
import { formatNotificationsForSystemPrompt, pushPendingNotification, type PendingNotification } from "../ops/pending-notifications.js";
import { cancelIdleNudge, scheduleIdleNudge } from "../ops/idle-nudge.js";
import { collectCanonicalBrowserEvents, recordCanonicalEvent } from "./session-bridge-observer.js";
import { getBus, streamChannel } from "./bus.js";
import type { CanonicalEvent } from "./types.js";
import { inboxStore } from "../inbox/index.js";
import { agentBindings } from "../session/agent-binding.js";
import { VERIFICATION_OP_TYPE } from "./verification-spend.js";
import { attemptDeliverableCorrection, correctionContextOf } from "./verification-correct.js";
import { figureCheckUpdate } from "./figure-check-note.js";

// Spy-wrap the two side-channel sinks the observer feeds on terminal state so
// the headless-job cases below can prove "no notification, no nudge". The real
// implementations still run underneath, so the ordinary-op cases are unchanged.
vi.mock("../ops/idle-nudge.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ops/idle-nudge.js")>();
  return { ...real, scheduleIdleNudge: vi.fn(real.scheduleIdleNudge) };
});
// The figures check's note on the reply (figure-check-note.ts): recorded, not written.
vi.mock("./figure-check-note.js", () => ({ figureCheckUpdate: vi.fn(), figureCheckStarted: vi.fn(), setFigureCheckBroadcaster: vi.fn() }));
vi.mock("./verification-correct.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./verification-correct.js")>()),
  attemptDeliverableCorrection: vi.fn(async () => false),
  correctionContextOf: vi.fn(),
}));
vi.mock("../ops/pending-notifications.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ops/pending-notifications.js")>();
  return { ...real, pushPendingNotification: vi.fn(real.pushPendingNotification) };
});

// Regression: chat_turn (and other sidebar-suppressed) ops were tracked in the
// session→op map but never released on terminal state, because the observer
// early-returned for those types BEFORE reaching releaseOpFromSession. The leak
// made listOpsForSession grow unbounded, which injected phantom
// "[PARALLEL CONTEXT]" workers into the system prompt.

const created: string[] = [];

function makeOp(id: string, type: string): void {
  writeOp({ id, type, status: "running" } as never);
  created.push(id);
}

function stateChanged(opId: string, to: string): CanonicalEvent {
  return { type: "state_changed", opId, body: { from: "running", to } } as unknown as CanonicalEvent;
}

afterEach(() => {
  for (const id of created) {
    try { rmSync(join(getLaxDir(), "operations", id), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  created.length = 0;
});

describe("session-bridge-observer — terminal release for suppressed op types", () => {
  it("releases a chat_turn op from the session map when it succeeds", () => {
    const sessionId = "sess-obs-chat";
    const opId = "op_chat_turn_test_release_1";
    makeOp(opId, "chat_turn");
    trackOpForSession(opId, sessionId, "prior user message");

    expect(listOpsForSession(sessionId)).toContain(opId);

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    // The leak: this used to still contain opId forever.
    expect(listOpsForSession(sessionId)).toEqual([]);
  });

  it("keeps a chat_turn op while it is still running", () => {
    const sessionId = "sess-obs-running";
    const opId = "op_chat_turn_test_running_1";
    makeOp(opId, "chat_turn");
    trackOpForSession(opId, sessionId, "prior user message");

    recordCanonicalEvent(stateChanged(opId, "running"));

    expect(listOpsForSession(sessionId)).toContain(opId);
  });

  it("releases on failed and cancelled too", () => {
    const sessionId = "sess-obs-fail";
    const failId = "op_chat_turn_test_fail_1";
    const cancelId = "op_voice_turn_test_cancel_1";
    makeOp(failId, "chat_turn");
    makeOp(cancelId, "voice_turn");
    trackOpForSession(failId, sessionId, "x");
    trackOpForSession(cancelId, sessionId, "y");

    recordCanonicalEvent(stateChanged(failId, "failed"));
    recordCanonicalEvent(stateChanged(cancelId, "cancelled"));

    expect(listOpsForSession(sessionId)).toEqual([]);
  });

  it.each(["failed", "cancelled"] as const)("preserves %s status instead of replaying stale success text", (status) => {
    const sessionId = `sess-obs-${status}`;
    const opId = `op_replay_${status}_1`;
    makeOp(opId, "research");
    appendOpMessage({
      opId, messageId: `message-${status}`, turnIdx: 0, seqInTurn: 0,
      role: "assistant", content: { text: "Done." }, createdAt: new Date().toISOString(),
    });
    trackOpForSession(opId, sessionId, "phone task");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, status));

    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: "bg_op_completed", status, summary: status,
    }));
    expect(broadcast).not.toHaveBeenCalledWith(sessionId, expect.objectContaining({ summary: "Done." }));
  });

  it("collects browser events without consuming core terminal side effects", () => {
    const sessionId = "sess-obs-split";
    const opId = "op_observer_projection_split";
    makeOp(opId, "research");
    trackOpForSession(opId, sessionId, "split projection");
    const event = stateChanged(opId, "succeeded");

    const projection = collectCanonicalBrowserEvents(event, sessionId);
    expect(projection?.events.map(candidate => candidate.type))
      .toEqual(["bg_op_completed", "worker_done"]);
    expect(listOpsForSession(sessionId)).toContain(opId);

    recordCanonicalEvent(event, "non-browser", sessionId);
    expect(listOpsForSession(sessionId)).toEqual([]);
  });

  it("keeps a timed-out sealed-test probe in activity without waking or nudging the chat", () => {
    const sessionId = "sess-obs-wall-probe";
    const opId = "op_observer_wall_probe";
    makeOp(opId, "holdout_wall_probe");
    trackOpForSession(opId, sessionId, "Independent holdout wall probe");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);
    vi.mocked(scheduleIdleNudge).mockClear();
    vi.mocked(pushPendingNotification).mockClear();

    recordCanonicalEvent({
      type: "turn_committed", opId, body: { turnIdx: 1, tools: [{ tool: "read", status: "blocked" }] },
    } as unknown as CanonicalEvent);
    recordCanonicalEvent(stateChanged(opId, "failed"));

    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: "bg_op_progress", line: expect.stringContaining("read (access blocked)"),
    }));
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: "bg_op_completed", status: "failed", activityOnly: true, title: "Sealed-test access check",
    }));
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
    expect(pushPendingNotification).not.toHaveBeenCalled();
    expect(listOpsForSession(sessionId)).not.toContain(opId);
  });

  it.each(["chat_turn", "agent_spawn", "voice_turn"])(
    "does not install sidebar stream forwarding for suppressed %s ops",
    (type) => {
      const sessionId = `sess-obs-suppressed-${type}`;
      const opId = `op_suppressed_stream_${type}`;
      makeOp(opId, type);
      trackOpForSession(opId, sessionId, "suppressed stream");
      const broadcast = vi.fn();
      setSessionBroadcaster(broadcast);

      recordCanonicalEvent({
        type: "state_changed", opId, body: { from: null, to: "queued" },
      } as unknown as CanonicalEvent, "non-browser", sessionId);
      getBus().publish(streamChannel(opId), { delta: "private lane output" });

      expect(broadcast).not.toHaveBeenCalled();
    },
  );

  it("does not turn model token deltas into sidebar activity rows", () => {
    // The op_stream channel carries the worker's own text, one `{delta}` per
    // token on a local model. Sampling it produced a sidebar row per fragment
    // ("We", "logo", "-serif"), so the activity count read as hundreds of
    // actions for a handful of real ones. Only canonical events belong here.
    const sessionId = "sess-obs-stream-prose";
    const opId = "op_app_build_stream_prose";
    makeOp(opId, "app_build");
    trackOpForSession(opId, sessionId, "Build app");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent({
      type: "state_changed", opId, body: { from: null, to: "queued" },
    } as unknown as CanonicalEvent, "non-browser", sessionId);
    broadcast.mockClear();

    for (const word of ["We", "logo", "headline", "modern", "-serif"]) {
      getBus().publish(streamChannel(opId), { delta: word });
    }
    getBus().publish(streamChannel(opId), { replace: true, text: "rewritten" });

    expect(broadcast).not.toHaveBeenCalled();
  });

  it("records a redirect in the transcript once the worker consumes it", () => {
    const sessionId = "sess-obs-redirect-applied";
    const opId = "op_app_build_redirect_applied";
    makeOp(opId, "app_build");
    trackOpForSession(opId, sessionId, 'Build app "sipdirty805-clone"');
    const broadcast = vi.fn();
    const persisted: Array<{ sessionId: string; content: string }> = [];
    setSessionBroadcaster(broadcast);
    setSessionPersister((sid, content) => persisted.push({ sessionId: sid, content }));

    recordCanonicalEvent({
      type: "redirect_applied", opId,
      body: { turnIdx: 3, instructionId: "i1", text: "make the header blue" },
    } as unknown as CanonicalEvent, "all", sessionId);

    expect(persisted).toHaveLength(1);
    expect(persisted[0].sessionId).toBe(sessionId);
    expect(persisted[0].content).toContain("make the header blue");
    // Assistant-shaped row: a `system` row is stripped by the next persist.
    expect(persisted[0].content).toContain("Redirect delivered");
  });

  it("does not record a redirect that was only QUEUED, never consumed", () => {
    // redirect_received means "an instruction is waiting" — the op can finish
    // or die before picking it up. Recording it would put a delivery in the
    // transcript that never happened.
    const sessionId = "sess-obs-redirect-received";
    const opId = "op_app_build_redirect_received";
    makeOp(opId, "app_build");
    trackOpForSession(opId, sessionId, "Build app");
    const persisted: string[] = [];
    setSessionBroadcaster(vi.fn());
    setSessionPersister((_sid, content) => persisted.push(content));

    recordCanonicalEvent({
      type: "redirect_received", opId, body: { actor: "user", instructionId: "i1" },
    } as unknown as CanonicalEvent, "all", sessionId);

    expect(persisted).toEqual([]);
  });

  it("persists exactly once — the browser-collect projection must not double-write", () => {
    const sessionId = "sess-obs-redirect-once";
    const opId = "op_app_build_redirect_once";
    makeOp(opId, "app_build");
    trackOpForSession(opId, sessionId, "Build app");
    const persisted: string[] = [];
    setSessionPersister((_sid, content) => persisted.push(content));

    const event = {
      type: "redirect_applied", opId,
      body: { turnIdx: 1, instructionId: "i1", text: "use orange" },
    } as unknown as CanonicalEvent;

    // collectCanonicalBrowserEvents runs the same mapping with core=false to
    // build the WS payload; only the core pass owns the write.
    const projection = collectCanonicalBrowserEvents(event, sessionId);

    expect(projection?.events.map(e => e.type)).toContain("bg_op_progress");
    expect(persisted).toEqual([]);
  });

  it("still surfaces committed turns, which is what the activity group is for", () => {
    const sessionId = "sess-obs-stream-turns";
    const opId = "op_app_build_stream_turns";
    makeOp(opId, "app_build");
    trackOpForSession(opId, sessionId, "Build app");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent({
      type: "turn_committed", opId, body: { turnIdx: 7, tools: ["glob"] },
    } as unknown as CanonicalEvent, "all", sessionId);

    const lines = broadcast.mock.calls
      .map(([, ev]) => (ev as { type: string; line?: string }))
      .filter(ev => ev.type === "bg_op_progress")
      .map(ev => ev.line);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("turn 7");
  });
});

// Regression: skill-review runs through runAgentViaCanonical on the background
// lane, bound by trackOpForSession to its synthetic fork session
// (skill-review-<ts>-<seq>). bg_op_* is a GLOBAL chat-WS event family, so an
// unsuppressed lifecycle put a "Worker: <reviewed-turn …> FAILED" card in every
// client's AGENTS panel and, two minutes later, an idle nudge ("hit a snag").
const TERMINAL_STATES = ["succeeded", "failed", "cancelled"] as const;

function queued(opId: string): CanonicalEvent {
  return { type: "state_changed", opId, body: { from: null, to: "queued" } } as unknown as CanonicalEvent;
}

describe("session-bridge-observer — skill_review never reaches the sidebar", () => {
  beforeEach(() => {
    vi.mocked(scheduleIdleNudge).mockClear();
    vi.mocked(pushPendingNotification).mockClear();
  });

  it.each(TERMINAL_STATES)("skill_review → %s emits no bg_op events, no pending notification and no idle nudge", (to) => {
    const sessionId = `sess-obs-skill-review-${to}`;
    const opId = `op_skill_review_${to}`;
    makeOp(opId, "skill_review");
    trackOpForSession(opId, sessionId, "reviewed turn");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(queued(opId));
    recordCanonicalEvent(stateChanged(opId, "running"));
    recordCanonicalEvent({ type: "turn_committed", opId, body: { turnIdx: 1, tools: [] } } as unknown as CanonicalEvent);
    recordCanonicalEvent({ type: "error", opId, body: { code: "boom", message: "x" } } as unknown as CanonicalEvent);
    getBus().publish(streamChannel(opId), { delta: "reviewer output" });
    recordCanonicalEvent(stateChanged(opId, to));

    expect(broadcast).not.toHaveBeenCalled();
    expect(pushPendingNotification).not.toHaveBeenCalled();
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
  });

  it.each(TERMINAL_STATES)("skill_review → %s is still released from the session at terminal", (to) => {
    const sessionId = `sess-obs-skill-review-release-${to}`;
    const opId = `op_skill_review_release_${to}`;
    makeOp(opId, "skill_review");
    trackOpForSession(opId, sessionId, "reviewed turn");

    recordCanonicalEvent(stateChanged(opId, "running"));
    expect(listOpsForSession(sessionId)).toContain(opId);

    recordCanonicalEvent(stateChanged(opId, to));
    expect(listOpsForSession(sessionId)).toEqual([]);
  });

  // Pin, not a regression: memory_consolidation must KEEP emitting — its
  // bg_op_queued/started (with opType) are the only feed for the ambient
  // "dreaming" dock in public/js/chat-agent-feeds-ambient.js. Never suppress it.
  it("memory_consolidation (dream) still emits bg_op_queued/started with opType and bg_op_completed", () => {
    const sessionId = "sess-obs-dream-1";
    const opId = "op_dream_memory_consolidation_1";
    makeOp(opId, "memory_consolidation");
    trackOpForSession(opId, sessionId, "dream pass");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(queued(opId));
    recordCanonicalEvent(stateChanged(opId, "running"));
    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "bg_op_queued", opType: "memory_consolidation" }));
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "bg_op_started", opType: "memory_consolidation" }));
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "bg_op_completed", status: "completed" }));
    expect(listOpsForSession(sessionId)).toEqual([]);
    cancelIdleNudge(sessionId);
  });

  it("an ordinary research op still emits, notifies and nudges", () => {
    const sessionId = "sess-obs-ordinary-research";
    const opId = "op_ordinary_research_1";
    makeOp(opId, "research");
    trackOpForSession(opId, sessionId, "look into it");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(queued(opId));
    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "bg_op_queued", opType: "research" }));
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "bg_op_completed", status: "completed" }));
    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({ opId, status: "completed" }));
    expect(scheduleIdleNudge).toHaveBeenCalledWith(sessionId, "look into it");
    expect(listOpsForSession(sessionId)).toEqual([]);
    cancelIdleNudge(sessionId);
  });
});

// Peter-approved invariant: background jobs never interrupt the user. The D1
// skeptic proved a failed dream op still raised an OS toast + a global FAILED
// card: memory_consolidation is deliberately NOT sidebar-suppressed (its
// bg_op_queued/started feed the ambient "dreaming" dock), so its terminal
// bg_op_completed rides the GLOBAL bg_op_* fan-out into every client's
// handleBgOpCompleted → window.desktop.showNotification + fallback card.
// The event must keep flowing (it is what flips the dock card out of
// "dreaming" and arms its 30-min prune), so the server stamps
// `headless: true` — derived from the ONE predicate, chat-ws/state.ts
// isHeadlessSession — and the browser skips toast + fallback card on it.
// Real user sessions must stay byte-identical: no headless key at all.
describe("session-bridge-observer — headless sessions stamp bg_op_completed", () => {
  it("a FAILED dream op emits bg_op_completed with headless:true and keeps the dock feed intact", () => {
    const sessionId = `dream-${Date.now()}`;
    const opId = "op_dream_headless_fail_1";
    writeOp({ id: opId, type: "memory_consolidation", status: "running", lastFailureReason: "consolidation crashed" } as never);
    created.push(opId);
    trackOpForSession(opId, sessionId, "dream pass");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(queued(opId));
    recordCanonicalEvent(stateChanged(opId, "running"));
    recordCanonicalEvent(stateChanged(opId, "failed"));

    // Dock feed unchanged: queued/started still carry the opType the ambient
    // partition keys on (public/js/chat-agent-feeds-ambient.js).
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "bg_op_queued", opType: "memory_consolidation" }));
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "bg_op_started", opType: "memory_consolidation" }));
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: "bg_op_completed", status: "failed", summary: "consolidation crashed", headless: true,
    }));
    cancelIdleNudge(sessionId);
  });

  it("a SUCCEEDED dream op is stamped too — the invariant is session-derived, not status-derived", () => {
    const sessionId = `dream-${Date.now()}-b1`;
    const opId = "op_dream_headless_ok_1";
    makeOp(opId, "memory_consolidation");
    trackOpForSession(opId, sessionId, "dream pass");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: "bg_op_completed", status: "completed", headless: true,
    }));
    cancelIdleNudge(sessionId);
  });

  it("a failed REAL op's bg_op_completed carries NO headless key — byte-same event as before", () => {
    const sessionId = "sess-obs-real-toast";
    const opId = "op_real_headless_absent_1";
    writeOp({ id: opId, type: "research", status: "running", lastFailureReason: "provider 500" } as never);
    created.push(opId);
    trackOpForSession(opId, sessionId, "look into it");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "failed"));

    const completedEvent = broadcast.mock.calls
      .map(([, event]) => event as Record<string, unknown>)
      .find((event) => event.type === "bg_op_completed");
    expect(completedEvent).toEqual({
      type: "bg_op_completed", opId, status: "failed", summary: "provider 500", filesChanged: [],
    });
    expect(completedEvent).not.toHaveProperty("headless");
    cancelIdleNudge(sessionId);
  });

  it("an eval_ session's chat_turn op still emits NOTHING (op-type suppression pin, test c)", () => {
    const sessionId = `eval_${Date.now()}`;
    const opId = "op_eval_chat_turn_fail_1";
    makeOp(opId, "chat_turn");
    trackOpForSession(opId, sessionId, "eval turn");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);
    vi.mocked(pushPendingNotification).mockClear();
    vi.mocked(scheduleIdleNudge).mockClear();

    recordCanonicalEvent(queued(opId));
    recordCanonicalEvent(stateChanged(opId, "failed"));

    expect(broadcast).not.toHaveBeenCalled();
    expect(pushPendingNotification).not.toHaveBeenCalled();
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
    expect(listOpsForSession(sessionId)).toEqual([]);
  });
});

// The verification tier is the harness checking and correcting its own work.
// Nothing of it is a worker in front of the user: no card, no progress line,
// no "that op just finished", no idle-time line. Its one trace for the user is
// the note on the reply it checked (figure-check-note.ts). A DISCREPANCIES
// verdict submits a correction; only when none can be submitted does the
// agent get a rework instruction. A finished correction tells the agent.
describe("session-bridge-observer — the verification tier is internal", () => {
  const CONFIRMED = "VERDICT: CONFIRMED\n| value | deliverable says | independent source says | match? |\n|---|---|---|---|\n| a | 1 | 1 | yes |";
  const DISCREPANCIES = "VERDICT: DISCREPANCIES\n| value | deliverable says | independent source says | match? |\n|---|---|---|---|\n| a | 1 | 2 | no |\n| b | 3 | 3 | yes |";

  beforeEach(() => {
    vi.mocked(figureCheckUpdate).mockClear();
    vi.mocked(scheduleIdleNudge).mockClear();
    vi.mocked(pushPendingNotification).mockClear();
    vi.mocked(attemptDeliverableCorrection).mockReset();
    vi.mocked(attemptDeliverableCorrection).mockResolvedValue(false);
    vi.mocked(correctionContextOf).mockReset();
  });

  function verifyOp(opId: string, finalText?: string): void {
    makeOp(opId, "verify_deliverable");
    if (finalText) appendOpMessage({
      opId, messageId: `${opId}-final`, turnIdx: 0, seqInTurn: 0,
      role: "assistant", content: { text: finalText }, createdAt: new Date().toISOString(),
    });
  }

  function bgEventsFor(broadcast: ReturnType<typeof vi.fn>, opId: string): string[] {
    return broadcast.mock.calls
      .map(([, event]) => event as Record<string, unknown>)
      .filter((event) => event.opId === opId)
      .map((event) => String(event.type));
  }

  it.each(["queued", "running", "succeeded", "failed", "cancelled"] as const)("a verification op reaching %s shows the user nothing", async (to) => {
    const sessionId = `sess-obs-verify-silent-${to}`;
    const opId = `op_verify_deliverable_silent_${to}`;
    verifyOp(opId, CONFIRMED);
    trackOpForSession(opId, sessionId, "Verification pass: build the sheet");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent({ type: "state_changed", opId, body: { from: to === "queued" ? null : "running", to } } as unknown as CanonicalEvent);
    recordCanonicalEvent({ type: "turn_committed", opId, body: { turnIdx: 0, tools: [] } } as unknown as CanonicalEvent);

    expect(bgEventsFor(broadcast, opId)).toEqual([]);
    expect(pushPendingNotification).not.toHaveBeenCalled();
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
    if (to !== "queued" && to !== "running") expect(listOpsForSession(sessionId)).toEqual([]);
    // Its one trace is the note on the reply: the figures match, or could not be checked.
    // A pass that is not part of a listed run has no coverage to report (figure-check-run.ts).
    if (to === "succeeded") await vi.waitFor(() => expect(figureCheckUpdate).toHaveBeenCalledWith(sessionId, "confirmed", 0, undefined));
    else if (to === "failed" || to === "cancelled") await vi.waitFor(() => expect(figureCheckUpdate).toHaveBeenCalledWith(sessionId, "unchecked", 0, undefined));
    else expect(figureCheckUpdate).not.toHaveBeenCalled();
  });

  it("DISCREPANCIES submits a correction and, once submitted, says nothing itself", async () => {
    const sessionId = "sess-obs-verify-correct";
    const opId = "op_verify_deliverable_correct_1";
    verifyOp(opId, DISCREPANCIES);
    trackOpForSession(opId, sessionId, "Verification pass: build the sheet");
    vi.mocked(attemptDeliverableCorrection).mockResolvedValue(true);
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "succeeded"));
    await vi.waitFor(() => expect(attemptDeliverableCorrection).toHaveBeenCalledTimes(1));
    expect(attemptDeliverableCorrection).toHaveBeenCalledWith({ verificationOpId: opId, sessionId, verdictText: expect.stringContaining("VERDICT: DISCREPANCIES"), mismatched: 1, checked: 2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(bgEventsFor(broadcast, opId)).toEqual([]);
    expect(pushPendingNotification).not.toHaveBeenCalled();
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
  });

  // Live 2026-12-22: the check counted calls in a repository's source, the
  // sentence was about the deployed bundle, and the correction wrote the
  // source count into it. A figure that measures something else is the
  // author's to weigh; nothing is written into the file for it.
  const OTHER_ONLY = "VERDICT: DISCREPANCIES\n| value | deliverable says | independent source says | match? |\n|---|---|---|---|\n| a | ~18 in the bundle | 37 in the source, not the bundle | different measure |\n| b | 3 | 3 | yes |";
  const MIXED = `${OTHER_ONLY}\n| c | 1 | 2 | no |`;

  it("a verdict with nothing but `different measure` rows corrects nothing and hands the table to the agent", async () => {
    const sessionId = "sess-obs-verify-other-measure";
    const opId = "op_verify_deliverable_other_1";
    verifyOp(opId, OTHER_ONLY);
    trackOpForSession(opId, sessionId, "Verification pass: write the handoff");
    setSessionBroadcaster(vi.fn());

    recordCanonicalEvent(stateChanged(opId, "succeeded"));
    await vi.waitFor(() => expect(pushPendingNotification).toHaveBeenCalledTimes(1));

    expect(attemptDeliverableCorrection).not.toHaveBeenCalled();
    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      opId, summary: expect.stringContaining("different measure"),
      verification: { mismatched: 0, checked: 2, corrected: false, otherMeasure: 1 },
    }));
    // Not a mismatch on the reply's note either: nothing like for like was found to differ.
    expect(figureCheckUpdate).not.toHaveBeenCalledWith(sessionId, "correcting", expect.anything(), undefined);
    expect(figureCheckUpdate).toHaveBeenLastCalledWith(sessionId, "unchecked", 0, undefined);
    cancelIdleNudge(sessionId);
  });

  it("beside a real mismatch, the correction is told how many rows are not its to change", async () => {
    const sessionId = "sess-obs-verify-mixed";
    const opId = "op_verify_deliverable_mixed_1";
    verifyOp(opId, MIXED);
    trackOpForSession(opId, sessionId, "Verification pass: write the handoff");
    vi.mocked(attemptDeliverableCorrection).mockResolvedValue(true);
    setSessionBroadcaster(vi.fn());

    recordCanonicalEvent(stateChanged(opId, "succeeded"));
    await vi.waitFor(() => expect(attemptDeliverableCorrection).toHaveBeenCalledTimes(1));

    expect(attemptDeliverableCorrection).toHaveBeenCalledWith({ verificationOpId: opId, sessionId, verdictText: expect.stringContaining("| c | 1 | 2 | no |"), mismatched: 1, checked: 3, otherMeasure: 1 });
  });

  it("once that correction lands, the rows it left alone go to the agent with the table", () => {
    const sessionId = "sess-obs-correct-then-weigh";
    const opId = "op_correct_deliverable_weigh_1";
    makeOp(opId, "correct_deliverable");
    appendOpMessage({
      opId, messageId: "corrected", turnIdx: 0, seqInTurn: 0,
      role: "assistant", content: { text: "CORRECTED: 1 values\n- c: 1 -> 2" }, createdAt: new Date().toISOString(),
    });
    vi.mocked(correctionContextOf).mockReturnValue({ parentTask: "write the handoff", deliverables: ["/w/handoff.md"], table: MIXED, mismatched: 1, checked: 3, otherMeasure: 1 });
    trackOpForSession(opId, sessionId, "Correcting figures: write the handoff");
    setSessionBroadcaster(vi.fn());

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({ verification: { mismatched: 1, checked: 3, corrected: true } }));
    expect(pushPendingNotification).toHaveBeenLastCalledWith(sessionId, expect.objectContaining({
      summary: MIXED, verification: { mismatched: 0, checked: 3, corrected: false, otherMeasure: 1 },
    }));
    cancelIdleNudge(sessionId);
  });

  it("when no correction can be submitted, the agent is told to correct the work and the reply's note says so", async () => {
    const sessionId = "sess-obs-verify-rework";
    const opId = "op_verify_deliverable_rework_1";
    verifyOp(opId, DISCREPANCIES);
    trackOpForSession(opId, sessionId, "Verification pass: build the sheet");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "succeeded"));
    await vi.waitFor(() => expect(pushPendingNotification).toHaveBeenCalledTimes(1));
    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      opId, task: "Verification pass: build the sheet", summary: expect.stringContaining("| a | 1 | 2 | no |"),
      verification: { mismatched: 1, checked: 2, corrected: false }, surfacedViaNudge: true,
    }));
    expect(figureCheckUpdate).toHaveBeenCalledWith(sessionId, "correcting", 1, undefined);
    expect(figureCheckUpdate).toHaveBeenLastCalledWith(sessionId, "mismatch", 1);
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
    expect(bgEventsFor(broadcast, opId)).toEqual([]);
    cancelIdleNudge(sessionId);
  });

  it("a finished correction tells the agent and marks the reply's note corrected, with no card and no extra line", () => {
    const sessionId = "sess-obs-correct-done";
    const opId = "op_correct_deliverable_done_1";
    makeOp(opId, "correct_deliverable");
    appendOpMessage({
      opId, messageId: "corrected", turnIdx: 0, seqInTurn: 0,
      role: "assistant", content: { text: "CORRECTED: 1 values\n- a: 1 -> 2" }, createdAt: new Date().toISOString(),
    });
    vi.mocked(correctionContextOf).mockReturnValue({ parentTask: "build the sheet", deliverables: ["/w/sheet.xlsx"], table: DISCREPANCIES, mismatched: 1, checked: 2 });
    trackOpForSession(opId, sessionId, "Correcting figures: build the sheet");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(bgEventsFor(broadcast, opId)).toEqual([]);
    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      opId, task: "build the sheet", summary: expect.stringContaining("CORRECTED: 1 values"),
      verification: { mismatched: 1, checked: 2, corrected: true }, surfacedViaNudge: true,
    }));
    expect(figureCheckUpdate).toHaveBeenCalledWith(sessionId, "corrected", 1);
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
    expect(listOpsForSession(sessionId)).toEqual([]);
    cancelIdleNudge(sessionId);
  });

  // Live 2026-11-25: a correction that broke the deck and answered COULD NOT
  // CORRECT ended "succeeded", and the note told the user 6 figures were corrected.
  it("a correction that says it could not correct is reported as not corrected, though its op succeeded", () => {
    const sessionId = "sess-obs-correct-refused";
    const opId = "op_correct_deliverable_refused_1";
    makeOp(opId, "correct_deliverable");
    appendOpMessage({
      opId, messageId: "refused", turnIdx: 0, seqInTurn: 0,
      role: "assistant", content: { text: "**COULD NOT CORRECT:** the deck could not be edited." }, createdAt: new Date().toISOString(),
    });
    vi.mocked(correctionContextOf).mockReturnValue({ parentTask: "build the deck", deliverables: ["/w/deck.pptx"], table: DISCREPANCIES, mismatched: 6, checked: 33 });
    trackOpForSession(opId, sessionId, "Correcting figures: build the deck");
    setSessionBroadcaster(vi.fn());

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      opId, summary: expect.stringContaining("COULD NOT CORRECT"), verification: { mismatched: 6, checked: 33, corrected: false },
    }));
    expect(figureCheckUpdate).toHaveBeenCalledWith(sessionId, "mismatch", 6);
    expect(figureCheckUpdate).not.toHaveBeenCalledWith(sessionId, "corrected", expect.anything());
    cancelIdleNudge(sessionId);
  });

  it("a correction that changed some of the values reports the rest as still not matching", () => {
    const sessionId = "sess-obs-correct-partial";
    const opId = "op_correct_deliverable_partial_1";
    makeOp(opId, "correct_deliverable");
    appendOpMessage({
      opId, messageId: "partial", turnIdx: 0, seqInTurn: 0,
      role: "assistant", content: { text: "CORRECTED: 4 values\n- a: 1 -> 2" }, createdAt: new Date().toISOString(),
    });
    vi.mocked(correctionContextOf).mockReturnValue({ parentTask: "build the deck", deliverables: ["/w/deck.pptx"], table: DISCREPANCIES, mismatched: 6, checked: 33 });
    trackOpForSession(opId, sessionId, "Correcting figures: build the deck");
    setSessionBroadcaster(vi.fn());

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(figureCheckUpdate).toHaveBeenCalledWith(sessionId, "mismatch", 2);
    expect(figureCheckUpdate).not.toHaveBeenCalledWith(sessionId, "corrected", expect.anything());
    cancelIdleNudge(sessionId);
  });

  it("a correction that did not finish falls back to the rework instruction, with the verifier's table", () => {
    const sessionId = "sess-obs-correct-failed";
    const opId = "op_correct_deliverable_failed_1";
    writeOp({ id: opId, type: "correct_deliverable", status: "running", lastFailureReason: "provider 500" } as never);
    created.push(opId);
    vi.mocked(correctionContextOf).mockReturnValue({ parentTask: "build the sheet", deliverables: ["/w/sheet.xlsx"], table: DISCREPANCIES, mismatched: 1, checked: 2 });
    trackOpForSession(opId, sessionId, "Correcting figures: build the sheet");
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "failed"));

    expect(bgEventsFor(broadcast, opId)).toEqual([]);
    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      opId, summary: DISCREPANCIES, verification: { mismatched: 1, checked: 2, corrected: false }, surfacedViaNudge: true,
    }));
    expect(figureCheckUpdate).toHaveBeenCalledWith(sessionId, "mismatch", 1);
    expect(scheduleIdleNudge).not.toHaveBeenCalled();
    cancelIdleNudge(sessionId);
  });
});

// A `succeeded` op that stopped at an iteration checkpoint (checkpoint-stop.ts:
// dry checkpoints / spend ceiling) is NOT done. await-op.ts already reported it
// to a PARENT as `partial` (op_wait / op_status), but this observer — the path
// every chat session actually sees — still mapped succeeded → "completed": a
// "✓ Background op … completed" notification with the worker's last text as
// the result, an "Open" link on the card, and a "that task finished" spoken
// line. The checkpoint's own event is the one record; the observer must read
// it and render the same PARTIAL line the parent gets.
describe("session-bridge-observer — a checkpoint-stopped op is partial, not completed", () => {
  beforeEach(() => {
    vi.mocked(scheduleIdleNudge).mockClear();
    vi.mocked(pushPendingNotification).mockClear();
  });

  function dryStop(opId: string, completedTurns: number): void {
    appendCanonicalEvent(opId, "iteration_checkpoint", { maxTurns: 3, completedTurns: 3, continuing: true });
    appendCanonicalEvent(opId, "iteration_checkpoint", {
      maxTurns: 3, completedTurns, continuing: false,
      stopReason: "dry-checkpoints", stopDetail: "two checkpoints in a row learned nothing new",
    });
  }

  it("renders the PARTIAL line, status partial, and no artifact link on every surface", () => {
    const sessionId = "sess-obs-partial";
    const opId = "op_app_build_partial_stop_1";
    // app_build with a known appUrl: the deterministic "Open" link source.
    writeOp({ id: opId, type: "app_build", status: "running", appUrl: "/apps/half-built/" } as never);
    created.push(opId);
    appendOpMessage({
      opId, messageId: "partial-last-text", turnIdx: 8, seqInTurn: 0,
      role: "assistant", content: { text: "APP_READY: /apps/half-built/ — all done!" }, createdAt: new Date().toISOString(),
    });
    dryStop(opId, 9);
    trackOpForSession(opId, sessionId, 'Build app "half-built"');
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    const partialLine = `PARTIAL — child op ${opId} stopped at a checkpoint after 9 turns (reason: dry-checkpoints: two checkpoints`;
    const completedEvent = broadcast.mock.calls
      .map(([, event]) => event as Record<string, unknown>)
      .find((event) => event.type === "bg_op_completed")!;
    expect(completedEvent.status).toBe("partial");
    expect(String(completedEvent.summary).startsWith(partialLine)).toBe(true);
    expect(completedEvent.summary).not.toContain("all done");
    expect(completedEvent).not.toHaveProperty("resultUrl");
    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({ type: "worker_done", status: "partial" }));

    expect(pushPendingNotification).toHaveBeenCalledTimes(1);
    const notification = vi.mocked(pushPendingNotification).mock.calls[0][1] as PendingNotification;
    expect(notification.status).toBe("partial");
    expect(notification.summary.startsWith(partialLine)).toBe(true);
    const block = formatNotificationsForSystemPrompt([notification]);
    expect(block).toContain(`◐ Background op \`${opId}\` stopped at a checkpoint (unfinished).`);
    expect(block).toMatch(/PARTIAL — child op .* NOT finished/);
    expect(block).not.toContain(`\`${opId}\` completed`);
    expect(block).toContain("EXCEPT any ◐ entry");

    expect(scheduleIdleNudge).toHaveBeenCalledWith(sessionId, 'Build app "half-built"');
    expect(listOpsForSession(sessionId)).toEqual([]);
    cancelIdleNudge(sessionId);
  });

  it("a genuinely finished op (its last checkpoint continued) still renders completed with its link", () => {
    const sessionId = "sess-obs-partial-control";
    const opId = "op_app_build_partial_control_1";
    writeOp({ id: opId, type: "app_build", status: "running", appUrl: "/apps/whole/" } as never);
    created.push(opId);
    appendOpMessage({
      opId, messageId: "control-last-text", turnIdx: 4, seqInTurn: 0,
      role: "assistant", content: { text: "APP_READY: /apps/whole/" }, createdAt: new Date().toISOString(),
    });
    appendCanonicalEvent(opId, "iteration_checkpoint", { maxTurns: 3, completedTurns: 3, continuing: true });
    trackOpForSession(opId, sessionId, 'Build app "whole"');
    const broadcast = vi.fn();
    setSessionBroadcaster(broadcast);

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    expect(broadcast).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      type: "bg_op_completed", status: "completed", summary: "APP_READY: /apps/whole/", resultUrl: "/apps/whole/",
    }));
    expect(pushPendingNotification).toHaveBeenCalledWith(sessionId, expect.objectContaining({ opId, status: "completed" }));
    // A chat's own op is announced in that chat, not posted to the inbox too.
    expect(inboxStore().list().find((i) => i.link?.opId === opId)).toBeUndefined();
    cancelIdleNudge(sessionId);
  });

  it("a partial notification does not arm the 'already completed' re-delegation guard", async () => {
    const { findRecentCompletionMatching } = await import("../ops/pending-notifications.js");
    const sessionId = "sess-obs-partial-guard";
    const opId = "op_research_partial_guard_1";
    makeOp(opId, "research");
    dryStop(opId, 6);
    trackOpForSession(opId, sessionId, "research the widget market in depth");
    setSessionBroadcaster(vi.fn());

    recordCanonicalEvent(stateChanged(opId, "succeeded"));

    // The PARTIAL line tells the parent to continue with a follow-up op that
    // names the same task; the completed-dedup guard must not block it.
    expect(findRecentCompletionMatching(sessionId, "research the widget market in depth")).toBeNull();
    cancelIdleNudge(sessionId);
  });
});

describe("session-bridge-observer — the user's inbox", () => {
  const itemFor = (opId: string) => inboxStore().list().filter((i) => i.kind === "job" && i.link?.opId === opId);
  // The ops below run for one of the user's personal agents, whose runs are
  // the user's own jobs; an op an ordinary chat started is told in that chat.
  const AGENT_SESSIONS = ["sess-inbox-1", "sess-inbox-2", "sess-inbox-doc", "sess-inbox-3", "skill-review-1-1"];
  beforeEach(() => { for (const id of AGENT_SESSIONS) agentBindings().setRun(id, "agent-steve"); });
  afterEach(() => { for (const id of AGENT_SESSIONS) agentBindings().unbind(id); });
  const finish =(opId: string, type: string, sessionId: string, to: string, task = "summarize the quarterly numbers") => {
    makeOp(opId, type);
    trackOpForSession(opId, sessionId, task);
    setSessionBroadcaster(vi.fn());
    recordCanonicalEvent(stateChanged(opId, to));
    cancelIdleNudge(sessionId);
  };

  // Every background task of an app build, finished or failed, landed in the
  // inbox as well as in the chat that started it (2026-12-03).
  it("an op an ordinary chat started posts nothing, finished or failed", () => {
    finish("op_inbox_chat_failed", "research", "sess-inbox-chat", "failed");
    finish("op_inbox_chat_done", "app_build", "sess-inbox-chat", "succeeded");
    expect(itemFor("op_inbox_chat_failed")).toEqual([]);
    expect(itemFor("op_inbox_chat_done")).toEqual([]);
  });

  it("a personal agent's failed background op posts one needs-you job item linked to its chat and op", () => {
    finish("op_inbox_failed_1", "research", "sess-inbox-1", "failed");
    const items = itemFor("op_inbox_failed_1");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: 'Background task "summarize the quarterly numbers" failed',
      needsYou: true,
      link: { sessionId: "sess-inbox-1", opId: "op_inbox_failed_1" },
    });
  });

  it("a completed op is information, and a replayed terminal event updates rather than duplicates", () => {
    finish("op_inbox_done_1", "research", "sess-inbox-2", "succeeded");
    trackOpForSession("op_inbox_done_1", "sess-inbox-2", "summarize the quarterly numbers");
    recordCanonicalEvent(stateChanged("op_inbox_done_1", "succeeded"));
    cancelIdleNudge("sess-inbox-2");
    const items = itemFor("op_inbox_done_1");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Background task "summarize the quarterly numbers" finished', needsYou: false });
  });

  // The path is spelled the way this platform's tools print it (a drive
  // letter and backslashes on Windows); the link is always a /files/ path.
  it("a document a worker created opens from the item, under /files/", () => {
    const opId = "op_inbox_doc_1";
    const sessionId = "sess-inbox-doc";
    makeOp(opId, "research");
    appendOpMessage({
      opId, messageId: "doc-created", turnIdx: 1, seqInTurn: 1,
      role: "tool_result", content: { text: `Created ${join(resolve(getRuntimeConfig().workspace), "reports", "q3.docx")} (12 KB)` }, createdAt: new Date().toISOString(),
    });
    trackOpForSession(opId, sessionId, "write the Q3 report");
    setSessionBroadcaster(vi.fn());
    recordCanonicalEvent(stateChanged(opId, "succeeded"));
    cancelIdleNudge(sessionId);
    expect(itemFor(opId)[0]?.link?.url).toBe("/files/reports/q3.docx");
  });

  it("a scheduled mission (the cron executor posts it), a verification pass and a headless harness op post nothing", () => {
    finish("op_inbox_mission_1", "scheduled_mission", "cron-job-1-1700000000000", "failed");
    finish("op_inbox_verify_1", VERIFICATION_OP_TYPE, "sess-inbox-3", "succeeded");
    finish("op_inbox_headless_1", "research", "skill-review-1-1", "failed");
    expect(itemFor("op_inbox_mission_1")).toEqual([]);
    expect(itemFor("op_inbox_verify_1")).toEqual([]);
    expect(itemFor("op_inbox_headless_1")).toEqual([]);
  });
});
