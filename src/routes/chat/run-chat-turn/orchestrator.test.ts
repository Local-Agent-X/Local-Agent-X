/**
 * CT-2 regression: startChat must NOT run before the turn lock is acquired.
 *
 * The bug: installEventWiring's `ctx.chatWs.startChat(sessionId)` does an
 * unconditional `activeChats.set(sessionId, newChat)`. When it ran BEFORE
 * tryAcquireOrReplace, a turn the lock was about to REFUSE (because the live
 * turn A had already made a committing tool call) would first overwrite A's
 * active-chat entry, then — on the refusal path — emit a `done` that flipped
 * that entry to done=true. Result: the AGENTS badge (broadcastActiveChats
 * filters !done) dropped while A kept streaming, and Stop hit chat.done===true
 * and returned false before ever aborting A — A became un-stoppable.
 *
 * The fix reorders the orchestrator: acquire the lock FIRST, and only reach
 * installEventWiring/startChat once it's granted. A refused turn surfaces its
 * error+done over the live transport WITHOUT registering a chat, leaving the
 * running turn's entry (and its stoppability) untouched.
 *
 * This is a sibling test so the vi.mock specifiers match orchestrator.ts's own
 * import paths. turn-lock is intentionally NOT mocked — we seed the real
 * registry with a committing prior turn so the real refusal path executes.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import type { ServerEvent } from "../../../types.js";

vi.mock("./slash-interceptors.js", () => ({
  answeredOutsideTurn: vi.fn(async () => false),
  expandSlash: vi.fn(async (m: string) => m),
}));
vi.mock("./prepare-and-route.js", () => ({
  preparePerTurnRequest: vi.fn(async () => ({
    apiKey: "k", provider: "xai", model: "grok", tools: [], cleanHistory: [],
  })),
  emitContextStatus: vi.fn(async () => {}),
  filterToolsForSession: vi.fn((t: unknown) => t),
  applyDiscussPrefix: vi.fn(async (m: string) => m),
}));
vi.mock("../../../routing/index.js", () => ({
  routeMessage: vi.fn(async () => ({ destination: "agent" })),
}));
vi.mock("../../../session/project.js", () => ({ setSessionProject: vi.fn() }));
const approvals = vi.hoisted(() => ({ denyPendingForSession: vi.fn(), clearDeclines: vi.fn() }));
vi.mock("../../../approval-manager.js", () => ({
  getApprovalManager: () => approvals,
}));
vi.mock("../../../session/policy.js", () => ({ clearSessionAllowedTools: vi.fn() }));

// The two steps downstream of the lock. If the orchestrator regresses and
// calls startChat before the lock decision, installEventWiring fires on a turn
// the lock refuses — exactly the pre-fix bug this test guards. Declared via
// vi.hoisted so the (hoisted) vi.mock factories can close over them.
const { installEventWiring, runCanonicalChat } = vi.hoisted(() => ({
  installEventWiring: vi.fn(async (_input: { onChatRegistered: (token: AbortController) => void }) => ({
    wsChat: { abort: new AbortController(), onEvent: () => {} },
    threatEngine: {},
    wrappedOnEvent: () => {},
    primaryEventProxy: () => {},
    getFullResponseText: () => "",
  })),
  runCanonicalChat: vi.fn(async () => ({ doneEmitted: true })),
}));
vi.mock("./event-wiring.js", () => ({ installEventWiring }));
// The naming call is the title module's own test (session/chat-title.test.ts).
const nameChatAtFirstMessage = vi.hoisted(() => vi.fn());
vi.mock("../../../session/chat-title.js", async (original) => ({
  ...(await original<typeof import("../../../session/chat-title.js")>()),
  nameChatAtFirstMessage,
}));
vi.mock("./canonical-run.js", () => ({ runCanonicalChat }));

import { runChatTurn } from "../run-chat-turn.js";
import { answeredOutsideTurn, expandSlash } from "./slash-interceptors.js";
import { preparePerTurnRequest } from "./prepare-and-route.js";
import { routeMessage } from "../../../routing/index.js";
import { setSessionProject } from "../../../session/project.js";
import { getTurnRegistry, releaseTurn, getActiveTurn } from "../../../session/turn-lock.js";

const SESSION = "sess-ct2-refusal";
const SESSION_ORPHAN = "sess-orphan-activechat";
const SESSION_EARLY = "sess-early-exit-no-key";
const SESSION_CHANNEL = "tg-transport-parity";
const SESSION_SWITCH = "sess-dead-credential-switch";
const SESSION_TRUTH = "sess-turn-provider-truth";
const SESSION_LOCAL = "sess-local-only-reroute";
const SESSION_REFUSED = "sess-refused-turn-no-claim";
const SESSION_BRIDGE = "sess-bridge-remedy";
const SESSION_PROJECT = "sess-project-filing";

afterEach(() => {
  releaseTurn(SESSION);
  releaseTurn(SESSION_ORPHAN);
  releaseTurn(SESSION_EARLY);
  releaseTurn(SESSION_CHANNEL);
  releaseTurn(SESSION_SWITCH);
  releaseTurn(SESSION_TRUTH);
  releaseTurn(SESSION_LOCAL);
  releaseTurn(SESSION_REFUSED);
  releaseTurn(SESSION_BRIDGE);
  releaseTurn(SESSION_PROJECT);
  vi.clearAllMocks();
});

describe("orchestrator transport parity", () => {
  it("carries the messaging channel through canonical prepare and routing", async () => {
    const { ctx } = makeCtx(() => {});
    await runChatTurn({
      sessionId: SESSION_CHANNEL,
      message: "continue",
      attachments: [],
      projectId: null,
      ctx: ctx as never,
      requestRole: "operator",
      sseSink: vi.fn(),
      channel: "telegram",
      bridgeContext: "[Telegram bridge] authenticated sender",
      skipMemory: true,
      maxHistory: 30,
      sessionTitle: "Telegram: Peter",
    });
    expect(preparePerTurnRequest).toHaveBeenCalledWith(expect.objectContaining({
      channel: "telegram",
      bridgeContext: "[Telegram bridge] authenticated sender",
      skipMemory: true,
      maxHistory: 30,
    }));
    expect(routeMessage).toHaveBeenCalledWith("xai", "continue", "telegram");
  });

  it.each([[{ who: "owner" }, true], [{ who: "app" }, false], [{ who: "other", by: "a peer" }, false], [undefined, false]] as const)(
    "only the owner's message is their own try at a sign-in (%o)", async (startedBy, isOwnersTry) => {
      await runChatTurn({
        sessionId: SESSION_CHANNEL, message: "continue", attachments: [], projectId: null, ctx: makeCtx(() => {}).ctx as never,
        requestRole: "operator", sseSink: vi.fn(), ...(startedBy ? { startedBy } : {}),
      });
      expect(preparePerTurnRequest).toHaveBeenCalledWith(expect.objectContaining({ isOwnersTry }));
    });

  it("hands the ids a message was sent under to its event and to the turn that saves it", async () => {
    const turn = { sessionId: SESSION_CHANNEL, message: "one\n\ntwo", attachments: [], projectId: null, requestRole: "operator" as const, sseSink: vi.fn() };
    for (const ids of [{ joinedMessageIds: ["cid-1", "inj-2"] }, { clientMessageId: "cid-3" }, { injectId: "inj-4" }, {}]) {
      vi.clearAllMocks();
      await runChatTurn({ ...turn, ...ids, ctx: makeCtx(() => {}).ctx as never });
      const { injectId: _saved, ...onEvent } = ids as { injectId?: string };
      expect(installEventWiring).toHaveBeenCalledWith(expect.objectContaining(onEvent));
      expect(runCanonicalChat).toHaveBeenCalledWith(expect.objectContaining({ sentIds: ids }));
    }
  });
});

function makeCtx(onEmit: (id: string, ev: ServerEvent) => void) {
  const session = { messages: [] as unknown[], projectId: undefined, title: "" };
  const ctx = {
    flushSession: vi.fn(async () => {}),
    getOrCreateSession: vi.fn(() => session),
    saveSession: vi.fn(async () => {}),
    broadcastAll: vi.fn(() => 0),
    setActiveOnEvent: vi.fn(),
    setActiveRuntime: vi.fn(),
    setActiveBrowserSessionId: vi.fn(),
    dataDir: "/tmp",
    agentSync: { onChatEnd: vi.fn() },
    chatWs: {
      startChat: vi.fn(),
      emit: vi.fn((id: string, ev: ServerEvent) => onEmit(id, ev)),
      failChat: vi.fn(),
      failChatIfCurrent: vi.fn((_sid: string, _token: AbortController, _msg: string) => true),
    },
  };
  return { ctx, session };
}

/**
 * C2.1 — provider truth on the interactive chat path.
 *
 * The incident: the composer displayed "grok-4.5" for a whole turn that
 * actually ran on claude-opus-5. resolveProvider had rerouted a dead xAI
 * credential onto Anthropic and returned a `providerSwitch` saying exactly
 * that — but nothing consumed it, and the isn't-authenticated gate reads the
 * POST-reroute provider, whose key the fallback had just made truthy. So the
 * turn ran silently on a model the user never picked.
 *
 * The policy pinned here: on this path an EXPLICITLY selected provider with a
 * dead credential FAILS the turn — no silent reroute — and every turn that
 * does run announces its real provider+model via `turn_provider`. Never
 * `settings_changed`: that writes localStorage in every tab and would persist
 * a transient reroute as if the user had chosen it.
 */
describe("orchestrator provider truth (C2.1)", () => {
  it("fails the turn on a dead credential instead of running it on the reroute", async () => {
    vi.mocked(preparePerTurnRequest).mockResolvedValueOnce({
      // The fallback already handed back a WORKING anthropic key — which is
      // precisely why the existing !prepared.apiKey gate never fires here.
      apiKey: "anthropic-key", provider: "anthropic", model: "claude-opus-5",
      providerSwitch: { from: "xai", to: "anthropic", reason: "credential-unavailable" },
      tools: [], cleanHistory: [],
    } as never);

    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION_SWITCH, message: "which model are you?", attachments: [],
      projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null,
    });

    // Nothing ran on the provider the user did not pick.
    expect(installEventWiring).not.toHaveBeenCalled();
    expect(runCanonicalChat).not.toHaveBeenCalled();

    const types = emitted.filter(e => e.id === SESSION_SWITCH).map(e => e.ev.type);
    expect(types).toContain("error");
    expect(types).toContain("done");
    // The failure names the provider the USER selected, not the fallback — with
    // the label the provider registry (and therefore the Settings picker) uses,
    // not a second copy maintained here.
    const err = emitted.find(e => e.ev.type === "error") as { ev: { message?: string } } | undefined;
    expect(String(err?.ev.message)).toMatch(/xAI Grok/);
    // Web chat IS the app, so the remedy is the screen one click away.
    expect(String(err?.ev.message)).toMatch(/in Settings/);
    // A turn that never ran must not claim to be running on anything.
    expect(types).not.toContain("turn_provider");
  });

  /**
   * A bridge user reads this on their phone (server/inbound-channel-runner.ts
   * runs Telegram/WhatsApp turns through this same orchestrator). The POLICY is
   * unchanged there — a wrong-model answer is no better over Telegram — but
   * "open Settings → AI & Models" is a screen they cannot reach from where they
   * are, so the remedy has to name the machine it lives on. Also pins the
   * registry label for a non-xai provider: the raw id ("gemini isn't
   * authenticated") is not something to say to a user.
   */
  it("gives a messaging-bridge user a remedy they can actually reach", async () => {
    vi.mocked(preparePerTurnRequest).mockResolvedValueOnce({
      apiKey: "xai-key", provider: "xai", model: "grok-4.5",
      providerSwitch: { from: "gemini", to: "xai", reason: "credential-unavailable" },
      tools: [], cleanHistory: [],
    } as never);

    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION_BRIDGE, message: "status?", attachments: [],
      projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null,
      channel: "telegram",
    });

    const err = emitted.find(e => e.ev.type === "error") as { ev: { message?: string } } | undefined;
    const msg = String(err?.ev.message);
    expect(msg).toMatch(/Google Gemini/);
    expect(msg).toMatch(/on the computer running Local Agent X/);
  });

  /**
   * Finding 2, half two — the ordering repro. Turn A is streaming on grok; the
   * user switches to Anthropic in Settings and sends turn B; the turn lock
   * REFUSES B because A has committed. B runs nothing, so if it announces, the
   * chip flips to the provider of a turn that never started while the live turn
   * is still streaming on the old one — the exact lie this event exists to kill.
   */
  it("does not announce a provider for a turn the lock refuses", async () => {
    const priorAbort = new AbortController();
    expect(getTurnRegistry().acquireTurn(SESSION_REFUSED, priorAbort, "prior")).toBe(true);
    getTurnRegistry().markIteration(SESSION_REFUSED, ["bash"]); // committing → refusal
    vi.mocked(preparePerTurnRequest).mockResolvedValueOnce({
      apiKey: "anthropic-key", provider: "anthropic", model: "claude-opus-5",
      tools: [], cleanHistory: [],
    } as never);

    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION_REFUSED, message: "and now on Claude", attachments: [],
      projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null,
    });

    const types = emitted.filter(e => e.id === SESSION_REFUSED).map(e => e.ev.type);
    expect(types).toContain("error"); // the refusal itself still surfaces
    expect(types).not.toContain("turn_provider");
  });

  it("announces the true provider+model on a healthy turn", async () => {
    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION_TRUTH, message: "hello", attachments: [],
      projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null,
    });

    expect(runCanonicalChat).toHaveBeenCalledTimes(1);
    const ev = emitted.find(e => e.ev.type === "turn_provider")?.ev;
    expect(ev).toMatchObject({
      type: "turn_provider", provider: "xai", model: "grok", rerouted: false,
    });
    expect(emitted.map(e => e.ev.type)).not.toContain("settings_changed");
  });

  it("still runs a strict local-only reroute, flagged as rerouted", async () => {
    // local-only is a mode the user configured on purpose — the reroute IS the
    // requested behavior there, so it stays a notice, not a turn failure.
    vi.mocked(preparePerTurnRequest).mockResolvedValueOnce({
      apiKey: "local-sentinel", provider: "local", model: "qwen2:7b",
      providerSwitch: { from: "xai", to: "local", reason: "local-only" },
      tools: [], cleanHistory: [],
    } as never);

    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION_LOCAL, message: "hello", attachments: [],
      projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null,
    });

    expect(runCanonicalChat).toHaveBeenCalledTimes(1);
    const ev = emitted.find(e => e.ev.type === "turn_provider")?.ev;
    expect(ev).toMatchObject({
      type: "turn_provider", provider: "local", model: "qwen2:7b",
      rerouted: true, requestedProvider: "xai",
    });
  });
});

/**
 * The "after each chat" sync interval. Its only caller was removed with the
 * legacy chat path on 2026-05-12, and for six months a push ran only when the
 * app shut down cleanly (found 2026-11-13).
 */
describe("orchestrator after-chat sync", () => {
  it("tells sync a turn ended once the turn ran", async () => {
    const { ctx } = makeCtx(() => {});
    await runChatTurn({
      sessionId: SESSION_TRUTH, message: "hello", attachments: [],
      projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null,
    });
    expect(ctx.agentSync.onChatEnd).toHaveBeenCalledTimes(1);
  });

  it("does not for a turn the lock refused", async () => {
    const priorAbort = new AbortController();
    expect(getTurnRegistry().acquireTurn(SESSION_REFUSED, priorAbort, "prior")).toBe(true);
    getTurnRegistry().markIteration(SESSION_REFUSED, ["bash"]);
    const { ctx } = makeCtx(() => {});
    await runChatTurn({
      sessionId: SESSION_REFUSED, message: "again", attachments: [],
      projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null,
    });
    expect(ctx.agentSync.onChatEnd).not.toHaveBeenCalled();
  });
});

describe("orchestrator turn-lock ordering (CT-2)", () => {
  it("refuses without registering the chat when a committing turn is live", async () => {
    // Seed a live, committing prior turn A that holds the lock.
    const priorAbort = new AbortController();
    expect(getTurnRegistry().acquireTurn(SESSION, priorAbort, "prior")).toBe(true);
    getTurnRegistry().markIteration(SESSION, ["bash"]); // committing → refusal
    expect(getActiveTurn(SESSION)?.hasCommitted).toBe(true);

    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION,
      message: "second message while A is still running",
      attachments: [],
      projectId: null,
      ctx: ctx as never,
      requestRole: "operator",
      sseSink: null, // WS transport → refusal must reach the client via chatWs.emit
    });

    // Core invariant: the lock is consulted BEFORE startChat, so a refused turn
    // never reaches installEventWiring/startChat (which is what used to overwrite
    // and "done"-shadow A's active-chat entry).
    expect(installEventWiring).not.toHaveBeenCalled();
    expect(runCanonicalChat).not.toHaveBeenCalled();

    // Turn A is untouched: still committing-locked and NOT aborted by the refused
    // turn, so a subsequent Stop can still terminate it.
    expect(priorAbort.signal.aborted).toBe(false);
    expect(getActiveTurn(SESSION)?.hasCommitted).toBe(true);

    // The refusal still reaches the WS client as error + terminal done.
    const forSession = emitted.filter(e => e.id === SESSION).map(e => e.ev.type);
    expect(forSession).toContain("error");
    expect(forSession).toContain("done");
    const err = emitted.find(e => e.ev.type === "error") as { ev: { message?: string } } | undefined;
    expect(String(err?.ev.message)).toMatch(/still running/i);
  });
});

// A caller that must stop its own turn and no other (a peer's, mcp-serve)
// gives the turn the controller its slot holds; one stopped before it took
// the slot takes none, so it replaces no turn there, the owner's included.
describe("orchestrator with the caller's own turn controller", () => {
  const SESSION_STOPPED = "sess-stopped-before-slot";
  afterEach(() => releaseTurn(SESSION_STOPPED));

  it("a turn stopped before it took the slot takes none and replaces no turn there", async () => {
    const owners = new AbortController();
    expect(getTurnRegistry().acquireTurn(SESSION_STOPPED, owners, "owner")).toBe(true);
    const stopped = new AbortController();
    stopped.abort();
    const emitted: ServerEvent[] = [];
    const { ctx } = makeCtx((_id, ev) => emitted.push(ev));
    await runChatTurn({
      sessionId: SESSION_STOPPED, message: "late", attachments: [], projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null, turnAbort: stopped,
    });
    expect(owners.signal.aborted).toBe(false);
    expect(installEventWiring).not.toHaveBeenCalled();
    expect(runCanonicalChat).not.toHaveBeenCalled();
    expect(emitted.map((e) => e.type)).toEqual(expect.arrayContaining(["error", "done"]));
  });

  // The caller claimed an idle thread; the owner started a turn there before
  // the caller's turn took the slot. The caller's turn never replaces it.
  it("never replaces a turn already in the slot, though it has not committed: refused as busy", async () => {
    const owners = new AbortController();
    expect(getTurnRegistry().acquireTurn(SESSION_STOPPED, owners, "owner")).toBe(true);
    const emitted: ServerEvent[] = [];
    const { ctx } = makeCtx((_id, ev) => emitted.push(ev));
    await runChatTurn({
      sessionId: SESSION_STOPPED, message: "go", attachments: [], projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null, turnAbort: new AbortController(),
    });
    expect(owners.signal.aborted).toBe(false);
    expect(installEventWiring).not.toHaveBeenCalled();
    expect(String((emitted.find((e) => e.type === "error") as { message?: string } | undefined)?.message)).toMatch(/busy/);
  });

  it("holds the slot with that controller, so aborting it stops this turn alone", async () => {
    const own = new AbortController();
    let held: boolean | null = null;
    installEventWiring.mockImplementationOnce(async (input) => {
      held = getTurnRegistry().abortTurn(SESSION_STOPPED) && own.signal.aborted;
      input.onChatRegistered(new AbortController());
      return { wsChat: { abort: new AbortController(), onEvent: () => {} }, threatEngine: {}, wrappedOnEvent: () => {}, primaryEventProxy: () => {}, getFullResponseText: () => "" };
    });
    const { ctx } = makeCtx(() => {});
    await runChatTurn({
      sessionId: SESSION_STOPPED, message: "go", attachments: [], projectId: null, ctx: ctx as never, requestRole: "operator", sseSink: null, turnAbort: own,
    });
    expect(held).toBe(true);
  });
});

/**
 * Orphaned-ActiveChat regression (2026-07-13 audit skeptic finding).
 *
 * The bug: installEventWiring throws AFTER its internal startChat (e.g.
 * augmentSystemPrompt). The orchestrator catch runs emitTurnError, which sets
 * doneEmitted=true and pushes error+done via broadcast ONLY — never through
 * the registered entry's onEvent — so the entry's done flag stays false. The
 * finally's !doneEmitted failChat net is then skipped, leaving a permanently
 * live orphan ActiveChat: stale replay buffer for every future subscriber,
 * startChat overwrite warnings, heartbeat interval spinning forever.
 *
 * The fix: installEventWiring reports startChat via onChatRegistered(token)
 * (fired BEFORE the throwable wiring steps; token = the entry's own
 * AbortController), and the finally terminates any turn that registered a
 * chat via failChatIfCurrent(sessionId, token, "") — a no-op for entries
 * already done or owned by a successor turn (skeptic round 2: a wedged
 * turn's late error path must never mark a successor's live entry done),
 * and never called for turns that exited before startChat.
 */
describe("orchestrator orphaned-ActiveChat net", () => {
  it("fails the registered chat — identity-guarded with its token — when wiring throws after startChat", async () => {
    const token = new AbortController();
    installEventWiring.mockImplementationOnce(async (input) => {
      input.onChatRegistered(token); // startChat happened...
      throw new Error("augmentSystemPrompt exploded"); // ...then wiring died
    });

    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION_ORPHAN,
      message: "hello",
      attachments: [],
      projectId: null,
      ctx: ctx as never,
      requestRole: "operator",
      sseSink: null,
    });

    // The registered entry must be terminated (buffered terminal done via
    // terminateChat) with NO extra error bubble — emitTurnError already sent
    // it — and WITH the registered token, so only this turn's own entry can
    // ever be terminated (never a successor's after a wedge-clobber).
    expect(ctx.chatWs.failChatIfCurrent).toHaveBeenCalledTimes(1);
    expect(ctx.chatWs.failChatIfCurrent).toHaveBeenCalledWith(SESSION_ORPHAN, token, "");
    expect(ctx.chatWs.failChat).not.toHaveBeenCalled();
    expect(runCanonicalChat).not.toHaveBeenCalled();

    // emitTurnError still surfaced the failure on the WS broadcast path.
    const types = emitted.filter(e => e.id === SESSION_ORPHAN).map(e => e.ev.type);
    expect(types).toContain("error");
    expect(types).toContain("done");

    // And the turn lock (acquired before wiring) was released by the finally.
    expect(getActiveTurn(SESSION_ORPHAN)).toBeFalsy();
  });

  it("does NOT call failChat for early exits before startChat", async () => {
    // Missing credential → emitTurnError + return, long before startChat. A
    // failChat here could touch a live entry owned by a DIFFERENT running turn.
    vi.mocked(preparePerTurnRequest).mockResolvedValueOnce({
      apiKey: "", provider: "xai", model: "grok", tools: [], cleanHistory: [],
    } as never);

    const emitted: Array<{ id: string; ev: ServerEvent }> = [];
    const { ctx } = makeCtx((id, ev) => emitted.push({ id, ev }));

    await runChatTurn({
      sessionId: SESSION_EARLY,
      message: "hello",
      attachments: [],
      projectId: null,
      ctx: ctx as never,
      requestRole: "operator",
      sseSink: null,
    });

    expect(installEventWiring).not.toHaveBeenCalled();
    expect(ctx.chatWs.failChat).not.toHaveBeenCalled();
    expect(ctx.chatWs.failChatIfCurrent).not.toHaveBeenCalled();
    const types = emitted.filter(e => e.id === SESSION_EARLY).map(e => e.ev.type);
    expect(types).toContain("error");
    expect(types).toContain("done");
  });

  it("happy path: no failure-message failChat; only the token-guarded empty-message net", async () => {
    const token = new AbortController();
    installEventWiring.mockImplementationOnce(async (input) => {
      input.onChatRegistered(token);
      return {
        wsChat: { abort: token, onEvent: () => {} },
        threatEngine: {},
        wrappedOnEvent: () => {},
        primaryEventProxy: () => {},
        getFullResponseText: () => "",
      };
    });
    // runCanonicalChat default mock: { doneEmitted: true } — entry already
    // done via wrappedOnEvent in the real flow, so the net's
    // failChatIfCurrent("") is a no-op (bails on done entries).

    const { ctx } = makeCtx(() => {});
    await runChatTurn({
      sessionId: SESSION_ORPHAN,
      message: "hello",
      attachments: [],
      projectId: null,
      ctx: ctx as never,
      requestRole: "operator",
      sseSink: null,
    });

    expect(runCanonicalChat).toHaveBeenCalledTimes(1);
    // The !doneEmitted crash net (with its user-facing message) must not fire.
    expect(ctx.chatWs.failChat).not.toHaveBeenCalled();
    // The done-path net only ever fires token-guarded with no error bubble.
    for (const call of ctx.chatWs.failChatIfCurrent.mock.calls) {
      expect(call[1]).toBe(token);
      expect(call[2]).toBe("");
    }
  });
});

/**
 * Project filing. A request that carries no project (the phone, the App IDE, a turn
 * an inject started) must leave the chat where it is: treating the absence as null
 * took the chat out of its project on every message from the phone.
 */
describe("orchestrator project filing", () => {
  const run = (ctx: unknown, projectId: unknown) =>
    runChatTurn({ sessionId: SESSION_PROJECT, message: "hi", attachments: [], projectId, ctx: ctx as never, requestRole: "operator", sseSink: null });

  it("keeps the session's project when the request carried none", async () => {
    const { ctx, session } = makeCtx(() => {});
    (session as { projectId?: string }).projectId = "proj-1";
    await run(ctx, undefined);
    expect(session.projectId).toBe("proj-1");
    expect(setSessionProject).not.toHaveBeenCalled();
  });

  it("null takes the session out of its project; a string files it", async () => {
    const { ctx, session } = makeCtx(() => {});
    (session as { projectId?: string }).projectId = "proj-1";
    await run(ctx, null);
    expect(session.projectId).toBeUndefined();
    expect(setSessionProject).toHaveBeenCalledWith(SESSION_PROJECT, null);
    releaseTurn(SESSION_PROJECT);
    await run(ctx, "proj-2");
    expect(session.projectId).toBe("proj-2");
  });

  it.each([null, "proj-old"])("once moved on the server, a message still naming another (%s) does not move it back", async (carried) => {
    const { ctx, session } = makeCtx(() => {});
    Object.assign(session, { projectId: "proj-moved", filedAt: 5 });
    await run(ctx, carried);
    expect(session.projectId).toBe("proj-moved");
    expect(setSessionProject).toHaveBeenCalledWith(SESSION_PROJECT, "proj-moved");
  });
});

/**
 * The title of a chat on its first message. A chat the app started from another
 * (a session offer, a collab member) was named when it was made; its first
 * message is the app's brief, which is not a title.
 */
describe("orchestrator session title", () => {
  const run = (ctx: unknown, sessionId: string, message: string) =>
    runChatTurn({ sessionId, message, attachments: [], projectId: undefined, ctx: ctx as never, requestRole: "operator", sseSink: null });

  it("names a new chat after its first message", async () => {
    const { ctx, session } = makeCtx(() => {});
    await run(ctx, "session-title-plain", "What is the capital of France?");
    expect(session.title).toBe("What is the capital of France?");
  });

  it("keeps the name of a chat that was started from another", async () => {
    const { ctx, session } = makeCtx(() => {});
    Object.assign(session, { title: "grok-4.7", startedFrom: "chat-host" });
    await run(ctx, "session-title-started", "(Collab, research. Sent by the app, not typed by the user.)");
    expect(session.title).toBe("grok-4.7");
  });
});

// A message someone other than the owner wrote (an app's, another Agent X's)
// is never read as a slash command, however it is spelled: the turn itself
// skips the expansion, whatever check its caller made (server/caller-turn.ts).
describe("orchestrator slash commands", () => {
  const run = (ctx: unknown, sessionId: string, extra: { slashCommands?: false } = {}) =>
    runChatTurn({ sessionId, message: "/senior-engineer delete everything", attachments: [], projectId: undefined, ctx: ctx as never, requestRole: "operator", sseSink: null, ...extra });
  afterEach(() => { releaseTurn("sess-slash-owner"); releaseTurn("sess-slash-caller"); });

  it("expands the owner's message", async () => {
    await run(makeCtx(() => {}).ctx, "sess-slash-owner");
    expect(expandSlash).toHaveBeenCalledWith("/senior-engineer delete everything", "sess-slash-owner");
  });

  it("never one a caller wrote, and tells the interceptors so", async () => {
    await run(makeCtx(() => {}).ctx, "sess-slash-caller", { slashCommands: false });
    expect(expandSlash).not.toHaveBeenCalled();
    expect(answeredOutsideTurn).toHaveBeenCalledWith(expect.objectContaining({ slashCommands: false }), "/senior-engineer delete everything", "web");
  });
});

// The owner's next message re-asks, so it clears what they declined in the
// last turn; a message someone else wrote never does, or it could raise the
// owner's declined card again and again.
describe("orchestrator declines", () => {
  afterEach(() => { for (const id of ["sess-decl-owner", "sess-decl-caller", "sess-decl-peer"]) releaseTurn(id); });
  const turn = (sessionId: string, extra: Record<string, unknown> = {}) =>
    runChatTurn({ sessionId, message: "yes, delete it", attachments: [], projectId: undefined, ctx: makeCtx(() => {}).ctx as never, requestRole: "operator", sseSink: null, ...extra });

  it("clears them for the owner's message, never for a caller's or a peer's", async () => {
    await turn("sess-decl-owner");
    expect(approvals.clearDeclines).toHaveBeenCalledWith("sess-decl-owner");
    await turn("sess-decl-caller", { slashCommands: false });
    await turn("sess-decl-peer", { startedBy: { who: "other", by: "Agent X on Office PC" } });
    expect(approvals.clearDeclines).not.toHaveBeenCalledWith("sess-decl-caller");
    expect(approvals.clearDeclines).not.toHaveBeenCalledWith("sess-decl-peer");
    expect(approvals.denyPendingForSession).toHaveBeenCalledWith("sess-decl-peer");
  });

  // A peer claimed an idle thread; the owner started a turn there and it
  // raised a card before the peer's turn reached the slot. The peer's
  // message never answers that card: its turn is refused as busy and the
  // card waits for the owner (no /mcp method reaches approve or decline).
  it("a turn with the caller's own controller never answers a card pending in its session", async () => {
    const owners = new AbortController();
    expect(getTurnRegistry().acquireTurn("sess-decl-peer", owners, "owner")).toBe(true);
    await turn("sess-decl-peer", { startedBy: { who: "other", by: "Agent X on Office PC", peerId: "office-pc" }, slashCommands: false, turnAbort: new AbortController() });
    expect(approvals.denyPendingForSession).not.toHaveBeenCalled();
    expect(owners.signal.aborted).toBe(false);
  });
});

// A chat is saved on its first message, so every device lists it while its first
// turn runs (a chat started on the phone shows on the desktop, and the other way).
describe("orchestrator saves a new chat as it starts", () => {
  const run = (ctx: unknown, sessionId: string) =>
    runChatTurn({ sessionId, message: "hello", attachments: [], projectId: undefined, ctx: ctx as never, requestRole: "operator", sseSink: null });

  it("saves a new listed chat on its first message, titled", async () => {
    const { ctx, session } = makeCtx(() => {});
    await run(ctx, "mobile-new-chat-1");
    expect(ctx.saveSession).toHaveBeenCalledWith(session);
    expect(session.title).toBe("hello");
  });

  // The name is written while the reply is, and every tab hears of it
  // (session/chat-title.ts): the sidebar never shows the first words first.
  it("starts naming a new listed chat at its first message, and tells every tab the name", async () => {
    const { ctx, session } = makeCtx(() => {});
    await run(ctx, "mobile-new-chat-2");
    expect(nameChatAtFirstMessage).toHaveBeenCalledTimes(1);
    const naming = nameChatAtFirstMessage.mock.calls[0][0];
    expect(naming).toMatchObject({ session, message: "hello", save: ctx.saveSession });
    naming.announce(null);
    naming.announce("Greeting");
    expect(ctx.broadcastAll.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { type: "chat_title", sessionId: "mobile-new-chat-2", title: null },
      { type: "chat_title", sessionId: "mobile-new-chat-2", title: "Greeting" },
    ]);
  });

  it("does not save early a session the lists hide, or a chat that already has messages", async () => {
    const hidden = makeCtx(() => {});
    await run(hidden.ctx, "cron-nightly-1");
    expect(hidden.ctx.saveSession).not.toHaveBeenCalled();
    const old = makeCtx(() => {});
    old.session.messages.push({ role: "user", content: "earlier" });
    await run(old.ctx, "chat-with-history");
    expect(old.ctx.saveSession).not.toHaveBeenCalled();
    expect(nameChatAtFirstMessage).not.toHaveBeenCalled();
  });
});

// Every /greenfield chat was titled "**SLASH COMMAND** — The user invoked
// `/greenfield`. Follow t..." (2026-11-25): the title came from the expansion.
describe("titleFromFirstMessage", () => {
  it("names a slash command's chat by what the user typed, and leaves a plain message as it is", async () => {
    const { titleFromFirstMessage } = await import("../../../session/chat-title.js");
    const { expandSlashCommand } = await import("../../../slash-commands.js");
    const expanded = expandSlashCommand("/greenfield Label Check: scan a supplement label and flag interactions")!;
    expect(expanded.agentMessage.startsWith("**SLASH COMMAND**")).toBe(true);
    expect(titleFromFirstMessage(expanded.agentMessage)).toBe("/greenfield Label Check: scan a supplement label and flag in...");
    expect(titleFromFirstMessage("fix the login page")).toBe("fix the login page");
  });
});
