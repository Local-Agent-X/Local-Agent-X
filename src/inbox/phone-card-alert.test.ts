// A card of work that came from the paired phone rings that phone once no phone
// shows its chat (phone-card-alert.ts). Through the real seams: the phone's own
// channel (ChatBridge), the turn's record, the ops, the approval manager and the
// inbox, whose inbox:posted is what rings (src/phone-push/).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const desk = vi.hoisted(() => ({ away: (_approvalId: string): void => { throw new Error("no desktop handler"); } }));
vi.mock("../chat-ws/broadcast.js", () => ({ broadcastAll: vi.fn(), broadcastToSession: vi.fn() }));
vi.mock("../desktop-bridge.js", async (original) => ({
  ...(await original<typeof import("../desktop-bridge.js")>()),
  registerDesktopApprovalAwayHandler: (handler: (approvalId: string) => void) => { desk.away = handler; },
}));

import { registerSpawnerProbe } from "../agency/running-workers.js";
import { APPROVAL_TIMEOUT_MS, getApprovalManager } from "../approval-manager.js";
import { ChatBridge } from "../broker-transport/chat-bridge.js";
import { EventBus } from "../event-bus.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { APP_TURN, OWNER_TURN, notePhoneTookPart, recordTurnStarter, type TurnStarter } from "../session/turn-starter.js";
import { inboxStore } from "./index.js";
import { startLiveApprovalCopies } from "./live-approval.js";
import { LEFT_GRACE_MS, UNSEEN_LIMIT_MS } from "./phone-card-alert.js";
import type { InboxItem } from "./types.js";

const CHAT = "chat-from-phone";
const WORKER = "agent-worker-1";
let dir: string;
const prev = process.env.LAX_DATA_DIR;
const rings: InboxItem[] = [];
const heard = ({ item }: { item: InboxItem }): void => { rings.push(item); };
let bridge: ChatBridge;
let calls = 0;

/** The phone's end of a chat channel. */
function connectPhone() {
  let message = (_text: string): void => {};
  let close = (): void => {};
  bridge.attach({ send: () => {}, onMessage: (h) => { message = h; }, onClose: (h) => { close = h; } });
  return {
    opens: (sessionId: string) => message(JSON.stringify({ type: "subscribe", sessionId })),
    closes: (sessionId: string) => message(JSON.stringify({ type: "unsubscribe", sessionId })),
    shows: (chatId: string | null) => message(JSON.stringify({ type: "chat_on_screen", chatId })),
    leaves: () => close(),
  };
}

function turn(starter: TurnStarter, phone: boolean, sessionId = CHAT): void {
  releaseTurn(sessionId);
  acquireTurn(sessionId, new AbortController());
  recordTurnStarter(sessionId, starter, undefined, phone);
}

/** Nobody came back: the grace for a phone with no link is over. */
const stayAway = (): void => { vi.advanceTimersByTime(LEFT_GRACE_MS); };

/** Raise a card, and come back once it is up. */
async function card(sessionId = CHAT, opId?: string): Promise<string> {
  let approvalId = "";
  void getApprovalManager().requestApprovalDetailed({
    asks: [{ kind: "tool-card" }], toolName: "bash", toolCallId: `t${++calls}`, sessionId, context: "May I?", args: { command: `n ${calls}` }, opId,
    emit: (e) => { if (e.type === "approval_requested") approvalId = e.approvalId; },
  });
  while (!approvalId) await new Promise((r) => setImmediate(r));
  return approvalId;
}

const op = (id: string, more: Partial<Op> = {}): void => writeOp({
  id, type: "chat_turn", task: "t", lane: "interactive", status: "running", ownerId: "local-user", visibility: "private",
  createdAt: new Date().toISOString(), attemptCount: 0, ...more,
} as Op);

beforeAll(() => { startLiveApprovalCopies(); });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  dir = mkdtempSync(join(tmpdir(), "lax-phone-card-"));
  process.env.LAX_DATA_DIR = dir;
  rings.length = 0;
  EventBus.on("inbox:posted", heard);
  bridge = new ChatBridge({ openLoopback: () => ({ send: () => {}, onOpen: () => {}, onMessage: () => {}, onClose: () => {}, close: () => {} }) });
  registerSpawnerProbe((id) => (id === WORKER ? CHAT : undefined));
});
afterEach(() => {
  for (const id of [CHAT, WORKER]) { getApprovalManager().clearSession(id); releaseTurn(id); }
  bridge.close();
  EventBus.off("inbox:posted", heard);
  vi.useRealTimers();
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

describe("a card of a turn that came from the phone", () => {
  beforeEach(() => turn(OWNER_TURN, true));

  it("rings when no phone is connected and none comes back within the grace", async () => {
    await card();
    vi.advanceTimersByTime(LEFT_GRACE_MS - 1);
    expect(rings).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(rings.map((r) => r.link)).toEqual([{ sessionId: CHAT }]);
  });

  it("never rings while the phone stays on the chat", async () => {
    connectPhone().opens(CHAT);
    await card();
    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS - 1);
    expect(rings).toHaveLength(0);
  });

  it("rings when the phone leaves while the card waits, after the grace", async () => {
    const phone = connectPhone();
    phone.opens(CHAT);
    await card();
    vi.advanceTimersByTime(60_000);
    phone.leaves();
    vi.advanceTimersByTime(LEFT_GRACE_MS - 1);
    expect(rings).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(rings).toHaveLength(1);
  });

  it("does not ring for a link that drops and comes back to the chat", async () => {
    const phone = connectPhone();
    phone.opens(CHAT);
    await card();
    phone.leaves();
    vi.advanceTimersByTime(LEFT_GRACE_MS / 2);
    connectPhone().opens(CHAT);
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
  });

  it("does not ring a phone that was between two links when the card went up", async () => {
    await card();
    vi.advanceTimersByTime(LEFT_GRACE_MS / 2);
    connectPhone().opens(CHAT);
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
  });

  it("waits past the grace for a phone that is back and still loading the chat", async () => {
    const phone = connectPhone();
    phone.opens(CHAT);
    await card();
    phone.leaves();
    vi.advanceTimersByTime(LEFT_GRACE_MS / 2);
    const back = connectPhone();
    vi.advanceTimersByTime(LEFT_GRACE_MS * 2);
    expect(rings).toHaveLength(0);
    back.opens(CHAT);
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
  });

  it("rings at the limit when the phone is back and never says which chat it shows", async () => {
    const phone = connectPhone();
    phone.opens(CHAT);
    await card();
    phone.leaves();
    vi.advanceTimersByTime(LEFT_GRACE_MS / 2);
    connectPhone();
    vi.advanceTimersByTime(UNSEEN_LIMIT_MS - LEFT_GRACE_MS / 2 - 1);
    expect(rings).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(rings).toHaveLength(1);
  });

  it("rings at the limit though the link keeps coming and going", async () => {
    await card();
    for (let at = 0; at < UNSEEN_LIMIT_MS; at += 6_000) {
      const phone = connectPhone();
      vi.advanceTimersByTime(3_000);
      phone.leaves();
      vi.advanceTimersByTime(3_000);
    }
    expect(rings).toHaveLength(1);
  });

  it("rings after the grace when the chat leaves the screen with the link alive, and not when it comes straight back", async () => {
    const phone = connectPhone();
    phone.opens(CHAT);
    await card();
    phone.closes(CHAT);
    vi.advanceTimersByTime(LEFT_GRACE_MS - 1);
    phone.opens(CHAT);
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
    phone.closes(CHAT);
    vi.advanceTimersByTime(LEFT_GRACE_MS);
    expect(rings).toHaveLength(1);
  });

  describe("from a phone that says what is on its screen", () => {
    it("rings after the grace when the chat leaves the screen, though the phone still follows it, and not when it is back in time", async () => {
      const phone = connectPhone();
      phone.shows(CHAT);
      phone.opens(CHAT);
      await card();
      phone.shows(null);
      vi.advanceTimersByTime(LEFT_GRACE_MS - 1);
      phone.shows(CHAT);
      vi.advanceTimersByTime(60_000);
      expect(rings).toHaveLength(0);
      phone.shows(null);
      phone.opens(CHAT);
      vi.advanceTimersByTime(LEFT_GRACE_MS);
      expect(rings).toHaveLength(1);
    });

    it("gives a card that goes up while a picker covers the chat the grace too", async () => {
      const phone = connectPhone();
      phone.shows(null);
      await card();
      expect(rings).toHaveLength(0);
      phone.shows(CHAT);
      vi.advanceTimersByTime(60_000);
      expect(rings).toHaveLength(0);
      phone.shows(null);
      await card();
      vi.advanceTimersByTime(LEFT_GRACE_MS);
      expect(rings).toHaveLength(2);
    });

    it("is not moved by what it follows, writes in or stops following", async () => {
      const phone = connectPhone();
      phone.shows(CHAT);
      phone.opens("another");
      phone.closes(CHAT);
      await card();
      vi.advanceTimersByTime(60_000);
      expect(rings).toHaveLength(0);
    });

    it("rings after the grace when it shows another chat", async () => {
      const phone = connectPhone();
      phone.opens(CHAT);
      phone.shows("another");
      await card();
      expect(rings).toHaveLength(0);
      stayAway();
      expect(rings).toHaveLength(1);
    });

    it("says it anew on each link: a new one starts as not having said", async () => {
      const phone = connectPhone();
      phone.shows(null);
      phone.leaves();
      connectPhone().opens(CHAT);
      await card();
      vi.advanceTimersByTime(60_000);
      expect(rings).toHaveLength(0);
    });
  });

  it("gives a phone that has just connected the grace to open the chat", async () => {
    const phone = connectPhone();
    await card();
    phone.opens(CHAT);
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
  });

  it("rings after the grace when the phone is on another chat, or goes to one", async () => {
    const phone = connectPhone();
    phone.opens("another");
    await card();
    stayAway();
    expect(rings).toHaveLength(1);
    phone.opens(CHAT);
    await card();
    phone.opens("another");
    vi.advanceTimersByTime(LEFT_GRACE_MS);
    expect(rings).toHaveLength(2);
  });

  it("does not ring for a card answered in the grace, and closes the copy of one answered later", async () => {
    const phone = connectPhone();
    phone.opens(CHAT);
    const first = await card();
    phone.leaves();
    getApprovalManager().resolveApproval(first, true);
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
    const second = await card();
    stayAway();
    expect(rings).toHaveLength(1);
    getApprovalManager().resolveApproval(second, true);
    expect(inboxStore().get(rings[0].id)?.resolvedAt).toBeTypeOf("number");
  });

  it("rings once when the desktop also says its user walked away, whichever is first", async () => {
    desk.away(await card());
    expect(rings).toHaveLength(1);
    const phone = connectPhone();
    phone.opens(CHAT);
    desk.away(await card());
    expect(rings).toHaveLength(2);
    phone.leaves();
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(2);
  });

  it("holds for the turn the app starts after it, and ends with the owner's next message at the desk", async () => {
    turn(APP_TURN, false);
    await card();
    stayAway();
    expect(rings).toHaveLength(1);
    turn(OWNER_TURN, false);
    await card();
    stayAway();
    expect(rings).toHaveLength(1);
  });
});

describe("a card of a turn that came from the desk", () => {
  beforeEach(() => turn(OWNER_TURN, false));

  it("keeps the desktop's rule alone, with no phone connected or one that leaves", async () => {
    const phone = connectPhone();
    phone.opens(CHAT);
    await card();
    phone.leaves();
    const approvalId = await card();
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
    desk.away(approvalId);
    expect(rings).toHaveLength(1);
  });

  it("follows the phone once the owner wrote into the turn from it", async () => {
    notePhoneTookPart(CHAT);
    await card();
    stayAway();
    expect(rings).toHaveLength(1);
  });
});

describe("a card of a worker", () => {
  it("is the phone's when the turn that started it was, whatever the chat does since", async () => {
    op("op_phone_turn", { sessionId: CHAT, fromPhone: true, status: "completed" });
    op("op_worker", { type: "agent_spawn", lane: "agent", sessionId: WORKER, parentOpId: "op_phone_turn" });
    turn(OWNER_TURN, false);
    await card(WORKER, "op_worker");
    stayAway();
    expect(rings).toHaveLength(1);
  });

  it("is the desk's when the turn that started it was, though the chat is on the phone now", async () => {
    op("op_desk_turn", { sessionId: CHAT, status: "completed" });
    op("op_worker", { type: "agent_spawn", lane: "agent", sessionId: WORKER, parentOpId: "op_desk_turn" });
    turn(OWNER_TURN, true);
    await card(WORKER, "op_worker");
    stayAway();
    expect(rings).toHaveLength(0);
  });

  it("waits in its chat: a phone showing that chat sees it", async () => {
    op("op_phone_turn", { sessionId: CHAT, fromPhone: true });
    op("op_worker", { type: "agent_spawn", lane: "agent", sessionId: WORKER, parentOpId: "op_phone_turn" });
    connectPhone().opens(CHAT);
    await card(WORKER, "op_worker");
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
  });
});

// The new process knows the work only by its op: no turn on record, no phone link yet.
describe("a card asked again after a restart", () => {
  beforeEach(() => op("op_cut_off", { sessionId: CHAT, fromPhone: true }));

  it("rings the phone its turn came from when it does not come back", async () => {
    await card(CHAT, "op_cut_off");
    stayAway();
    expect(rings).toHaveLength(1);
  });

  it("does not ring one that reconnects to the chat", async () => {
    await card(CHAT, "op_cut_off");
    vi.advanceTimersByTime(LEFT_GRACE_MS / 2);
    const phone = connectPhone();
    vi.advanceTimersByTime(LEFT_GRACE_MS);
    phone.opens(CHAT);
    vi.advanceTimersByTime(60_000);
    expect(rings).toHaveLength(0);
  });
});
