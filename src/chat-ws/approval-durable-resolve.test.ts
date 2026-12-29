/**
 * WS durable-resolve fallback for approval_response frames the in-process
 * ApprovalManager doesn't know (server restart / rediscovered durable card).
 *
 * Covers:
 *   - unknown in-process id + client-sent opId with a matching, in-window
 *     column → opResolveApproval called, approval_resolved reply with
 *     delivery:"recorded"
 *   - no opId on the frame → error reply, canonical layer never touched
 *     (durable resolution REQUIRES the client-sent opId; no directory scan)
 *   - expired column → resolved as timeout via resolveExpiredPendingApproval,
 *     the user's decision is NOT recorded, error reply
 *   - column mismatch / opResolveApproval failure → the existing error shape
 *   - router wiring: an approval_response frame whose id the manager rejects
 *     falls through to the durable path (happy path untouched)
 *   - a live card answered over the socket: Deny and Allow, remembered or not,
 *     reach the waiting tool call through the real ApprovalManager
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi, type Mock } from "vitest";
import type { WebSocket } from "ws";
import type { ServerEvent } from "../types.js";
import { APPROVAL_TIMEOUT_MS, getApprovalManager } from "../approval-manager.js";
import {
  resolveDurableApproval,
  _setCanonicalImportForTest,
} from "./approval-durable-resolve.js";
import { attachMessageRouter } from "./message-router.js";

afterAll(() => _setCanonicalImportForTest(null));

function mkWs() {
  const sent: string[] = [];
  const ws = { send: (p: string) => { sent.push(p); } } as unknown as WebSocket;
  return { ws, frames: () => sent.map(p => JSON.parse(p) as Record<string, unknown>) };
}

type OpResolveFn = (
  opId: string,
  approvalId: string,
  approved: boolean,
  rememberForSession?: boolean,
) =>
  | { ok: true; delivery: "delivered" | "recorded" }
  | { ok: false; code: string; message: string };

interface Fakes {
  resolve: Mock<OpResolveFn>;
  expire: Mock<(opId: string) => boolean>;
}

function fakeCanonical(over: {
  pending?: Record<string, { approvalId: string; toolName: string; requestedAt: number }>;
  resolve?: Mock<OpResolveFn>;
} = {}): Fakes {
  const resolve: Mock<OpResolveFn> =
    over.resolve ?? vi.fn<OpResolveFn>(() => ({ ok: true, delivery: "recorded" }));
  const expire = vi.fn((_opId: string) => true);
  _setCanonicalImportForTest(async () => ({
    readPendingApproval: (opId: string) => over.pending?.[opId] ?? null,
    resolveExpiredPendingApproval: expire,
    opResolveApproval: resolve,
  }));
  return { resolve, expire };
}

const inWindow = (approvalId: string) => ({ approvalId, toolName: "bash", requestedAt: Date.now() - 1_000 });

beforeEach(() => _setCanonicalImportForTest(null));

describe("resolveDurableApproval", () => {
  it("client-sent opId with a matching in-window column → recorded + approval_resolved reply", async () => {
    const { resolve } = fakeCanonical({ pending: { op_a: inWindow("apr-1") } });
    const { ws, frames } = mkWs();
    await resolveDurableApproval(ws, "apr-1", true, false, "op_a");

    expect(resolve).toHaveBeenCalledWith("op_a", "apr-1", true, false);
    expect(frames()).toEqual([{
      type: "approval_resolved",
      approvalId: "apr-1",
      toolName: "bash",
      approved: true,
      delivery: "recorded",
    }]);
  });

  it("no opId on the frame → error reply, no resolve attempt", async () => {
    const { resolve } = fakeCanonical({ pending: { op_b: inWindow("apr-2") } });
    const { ws, frames } = mkWs();
    await resolveDurableApproval(ws, "apr-2", true, false, undefined);

    expect(resolve).not.toHaveBeenCalled();
    expect(frames()).toEqual([{ type: "error", message: "Unknown or expired approval: apr-2" }]);
  });

  it("expired column → timeout via resolveExpiredPendingApproval, decision dropped, error reply", async () => {
    const { resolve, expire } = fakeCanonical({
      pending: {
        op_c: { approvalId: "apr-3", toolName: "bash", requestedAt: Date.now() - APPROVAL_TIMEOUT_MS },
      },
    });
    const { ws, frames } = mkWs();
    await resolveDurableApproval(ws, "apr-3", true, false, "op_c");

    expect(expire).toHaveBeenCalledWith("op_c");
    expect(resolve).not.toHaveBeenCalled();
    expect(frames()).toEqual([{ type: "error", message: "Unknown or expired approval: apr-3" }]);
  });

  it("column belongs to a different approvalId → error reply, no resolve attempt", async () => {
    const { resolve } = fakeCanonical({ pending: { op_d: inWindow("apr-other") } });
    const { ws, frames } = mkWs();
    await resolveDurableApproval(ws, "apr-ghost", true, false, "op_d");

    expect(resolve).not.toHaveBeenCalled();
    expect(frames()).toEqual([{ type: "error", message: "Unknown or expired approval: apr-ghost" }]);
  });

  it("opResolveApproval failure → error reply", async () => {
    fakeCanonical({
      pending: { op_e: inWindow("apr-5") },
      resolve: vi.fn<OpResolveFn>(() => ({ ok: false, code: "unknown_op", message: "gone" })),
    });
    const { ws, frames } = mkWs();
    await resolveDurableApproval(ws, "apr-5", false, false, "op_e");

    expect(frames()).toEqual([{ type: "error", message: "Unknown or expired approval: apr-5" }]);
  });
});

describe("message-router approval_response wiring", () => {
  it("an id the manager rejects falls through to the durable path", async () => {
    const { resolve } = fakeCanonical({ pending: { op_ws: inWindow("apr-ws") } });
    const sent: string[] = [];
    let onMessage: ((data: Buffer) => unknown) | null = null;
    const ws = {
      readyState: 1,
      send: (p: string) => { sent.push(p); },
      on: (evt: string, cb: (data: Buffer) => unknown) => { if (evt === "message") onMessage = cb; },
    } as unknown as WebSocket;
    attachMessageRouter({ ws, subscriptions: new Set() });

    // No card with this id was ever registered in-process, so
    // ApprovalManager.resolveApproval returns false and the durable
    // fallback must take over.
    await onMessage!(Buffer.from(JSON.stringify({
      type: "approval_response", approvalId: "apr-ws", approved: true, opId: "op_ws",
    })));

    expect(resolve).toHaveBeenCalledWith("op_ws", "apr-ws", true, false);
    const frames = sent.map(p => JSON.parse(p) as Record<string, unknown>);
    expect(frames).toEqual([{
      type: "approval_resolved",
      approvalId: "apr-ws",
      toolName: "bash",
      approved: true,
      delivery: "recorded",
    }]);
  });

  it("a Deny the manager does not know is recorded as a denial, with remember ticked or not", async () => {
    for (const rememberForSession of [false, true]) {
      const { resolve } = fakeCanonical({ pending: { op_deny: inWindow("apr-deny") } });
      const page = connectPage();
      await page.send({
        type: "approval_response", approvalId: "apr-deny", approved: false, rememberForSession, opId: "op_deny",
      });

      expect(resolve.mock.calls).toEqual([["op_deny", "apr-deny", false, rememberForSession]]);
      expect(page.frames()).toEqual([{
        type: "approval_resolved",
        approvalId: "apr-deny",
        toolName: "bash",
        approved: false,
        delivery: "recorded",
      }]);
    }
  });
});

/** A page's socket on the real router: `send` delivers one frame from it. */
function connectPage() {
  const sent: string[] = [];
  let onMessage: ((data: Buffer) => unknown) | null = null;
  const ws = {
    readyState: 1,
    send: (p: string) => { sent.push(p); },
    on: (evt: string, cb: (data: Buffer) => unknown) => { if (evt === "message") onMessage = cb; },
  } as unknown as WebSocket;
  attachMessageRouter({ ws, subscriptions: new Set() });
  return {
    send: async (frame: Record<string, unknown>) => { await onMessage!(Buffer.from(JSON.stringify(frame))); },
    frames: () => sent.map(p => JSON.parse(p) as Record<string, unknown>),
  };
}

describe("approval_response on a live card: what the waiting tool call gets", () => {
  const manager = getApprovalManager();
  let sessionId: string;
  let nextSession = 0;

  beforeEach(() => { sessionId = `ws-live-card-${++nextSession}`; });
  afterEach(() => {
    manager.clearSession(sessionId);
    manager.clearSession(otherSession());
  });

  const otherSession = () => `${sessionId}-other`;

  /** A tool call asking the owner, as the tool-execution gates ask.
   *  `cardId` is null when the manager answered without raising a card. */
  function askOwner(command = "npm test", session = sessionId) {
    const events: ServerEvent[] = [];
    const outcome = manager.requestApprovalDetailed({
      asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-1",
      sessionId: session,
      context: "Run a command",
      args: { command },
      emit: (e) => { events.push(e); },
    });
    const card = events.find((e) => e.type === "approval_requested");
    return { outcome, events, cardId: card?.type === "approval_requested" ? card.approvalId : null };
  }

  /** The owner's next message: a denied call may be asked about again. */
  const nextUserTurn = () => manager.clearDeclines(sessionId);

  for (const rememberForSession of [false, true]) {
    it(`Deny${rememberForSession ? " with remember ticked" : ""}: the call is denied, and no yes is remembered`, async () => {
      const page = connectPage();
      const first = askOwner();
      expect(first.cardId).not.toBeNull();
      await page.send({ type: "approval_response", approvalId: first.cardId, approved: false, rememberForSession });

      expect(await first.outcome).toMatchObject({ approved: false, reason: "declined" });
      expect(first.events).toContainEqual(expect.objectContaining({
        type: "approval_resolved", approvalId: first.cardId, approved: false, reason: "declined",
      }));
      expect(page.frames()).toEqual([]);

      // The same call again in this turn is refused without a second card.
      const repeat = askOwner();
      expect(await repeat.outcome).toMatchObject({ approved: false, reason: "declined" });
      expect(repeat.cardId).toBeNull();

      // Next turn it is asked about afresh: a remembered yes would run it.
      nextUserTurn();
      const later = askOwner();
      expect(later.cardId).not.toBeNull();
      await page.send({ type: "approval_response", approvalId: later.cardId, approved: false });
      expect(await later.outcome).toMatchObject({ approved: false, reason: "declined" });
    });
  }

  it("Allow: the call is approved, once; the same call asks again", async () => {
    const page = connectPage();
    const first = askOwner();
    await page.send({ type: "approval_response", approvalId: first.cardId, approved: true, rememberForSession: false });
    expect(await first.outcome).toMatchObject({ approved: true });
    expect(page.frames()).toEqual([]);

    expect(askOwner().cardId).not.toBeNull();
  });

  it("Allow with remember ticked: the call is approved, and the same call is not asked about again", async () => {
    const page = connectPage();
    const first = askOwner();
    await page.send({ type: "approval_response", approvalId: first.cardId, approved: true, rememberForSession: true });
    expect(await first.outcome).toMatchObject({ approved: true });

    const second = askOwner();
    expect(second.cardId).toBeNull();
    expect(await second.outcome).toMatchObject({ approved: true });
  });

  it.each([
    ["no approved field", {}],
    ["approved: null", { approved: null }],
    ["approved: 0", { approved: 0 }],
    ['approved: "false"', { approved: "false" }],
    ['approved: "true"', { approved: "true" }],
    ["approved: 1", { approved: 1 }],
    ["approved: an object", { approved: {} }],
  ])("a frame with no yes in it (%s) never approves the call", async (_name, answer) => {
    const page = connectPage();
    const first = askOwner();
    expect(first.cardId).not.toBeNull();
    await page.send({ type: "approval_response", approvalId: first.cardId, ...answer });
    // Ending the session settles the card if the frame left it waiting.
    manager.clearSession(sessionId);
    expect(await first.outcome).toMatchObject({ approved: false });
  });

  it('Allow with rememberForSession: "false" approves once; the same call asks again', async () => {
    const page = connectPage();
    const first = askOwner();
    await page.send({ type: "approval_response", approvalId: first.cardId, approved: true, rememberForSession: "false" });
    expect(await first.outcome).toMatchObject({ approved: true });
    expect(askOwner().cardId).not.toBeNull();
  });

  type Asked = ReturnType<typeof askOwner>;
  const waiting = (asked: Asked) => manager.pendingCard(asked.cardId!) !== undefined;

  /** Two calls waiting at once, each on a card of its own. */
  function askTwice(secondSession = sessionId) {
    const older = askOwner("npm test");
    const newer = askOwner("npm run deploy", secondSession);
    expect([waiting(older), waiting(newer)]).toEqual([true, true]);
    expect(older.cardId).not.toBe(newer.cardId);
    return { older, newer };
  }

  /** What an answer to a card gives the call waiting on it. */
  const given = (approved: boolean) => (approved ? { approved } : { approved, reason: "declined" });

  describe.each([
    ["one session", () => sessionId],
    ["two sessions", otherSession],
  ])("two cards waiting in %s", (_name, secondSession) => {
    it.each([
      ["Allow", "older", true],
      ["Allow", "newer", true],
      ["Deny", "older", false],
      ["Deny", "newer", false],
    ] as const)("%s for the %s card answers that call alone; the other waits for its own answer", async (_answer, named, approved) => {
      const page = connectPage();
      const cards = askTwice(secondSession());
      const answered = cards[named];
      const other = cards[named === "older" ? "newer" : "older"];

      await page.send({ type: "approval_response", approvalId: answered.cardId, approved });
      expect({ answered: waiting(answered), other: waiting(other) }).toEqual({ answered: false, other: true });
      expect(await answered.outcome).toMatchObject(given(approved));
      expect(other.events.map((e) => e.type)).toEqual(["approval_requested"]);

      await page.send({ type: "approval_response", approvalId: other.cardId, approved: !approved });
      expect(waiting(other)).toBe(false);
      expect(await other.outcome).toMatchObject(given(!approved));
    });
  });

  it.each([true, false])("an answer (approved: %s) naming no live card settles neither waiting card, and goes to the durable path", async (approved) => {
    const { resolve } = fakeCanonical({ pending: { op_gone: inWindow("apr-gone") } });
    const page = connectPage();
    const { older, newer } = askTwice();
    await page.send({ type: "approval_response", approvalId: "apr-gone", approved, opId: "op_gone" });

    expect([waiting(older), waiting(newer)]).toEqual([true, true]);
    expect(resolve).toHaveBeenCalledWith("op_gone", "apr-gone", approved, false);
  });
});
