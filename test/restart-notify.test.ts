// Where a restart the agent was asked for reports back, what it says, and that
// it says it once. Driven through the real marker, the real chat store on disk
// and the real inbox; only a bridge's wire is a stand-in.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askForRestartReport, reportRestart, resolveNotifyTarget, restartAndReport, restartOutcome, sendRestartPingIfPending,
  _resetRestartReportsForTest, type RestartNotice,
} from "../src/restart-notify.js";
import { keepSessionContextReading, recordSessionContextReading, resetSessionContextReadings, sessionContextReading } from "../src/canonical-loop/public/context-reading.js";
import { setChatHandler } from "../src/chat-ws/chat-handler.js";
import { isAppWritten } from "../src/harness-rows.js";
import { listInbox } from "../src/inbox/index.js";
import type { MemoryIndex } from "../src/memory/index.js";
import { SessionStore } from "../src/memory/session-store.js";
import { createSessionHelpers } from "../src/server/session-helpers.js";
import { setMessagingBridge } from "../src/session/channel-registry.js";
import { acquireTurn, releaseTurn } from "../src/session/turn-lock.js";
import { EventBus } from "../src/event-bus.js";
import { recordInterruptedUpdate } from "../src/update-interrupted.js";
import { restart } from "../src/tools/restart-tool.js";

const FROM = "a".repeat(40);
const TO = "b".repeat(40);
const OTHER = "c".repeat(40);
const CHAT = "chat-phone-1";
const memoryIndex = { markDirty() {}, async indexChunksIdempotent() { return { added: 0 }; } } as unknown as MemoryIndex;

let dir: string;
let store: SessionStore;
let helpers: ReturnType<typeof createSessionHelpers>;
let rung: string[];
const onPosted = ({ item }: { item: { title: string } }) => { rung.push(item.title); };

/** A process starts: nothing in memory, everything on disk as it was left. */
function startProcess(): void {
  _resetRestartReportsForTest();
  store = new SessionStore(dir);
  helpers = createSessionHelpers({ sessionStore: store, memoryIndex, dataDir: dir, maxCached: 10 });
}
const bootOn = (commit: string | null, addRow = helpers.appendAssistantRowOnce, includes: boolean | null = null) =>
  reportRestart({ addRow, runningCommit: async () => commit, includesCommit: async () => includes });
const writeRestartNotices = (budgetMs: number) => restartAndReport(budgetMs, () => true);
const marker = () => join(dir, "restart-notify.json");
const texts = (id = CHAT) => (store.load(id)?.messages ?? []).map((m) => String(m.content));
const inbox = () => listInbox().items;

function askedFrom(sessionId: string, update = false): void {
  askForRestartReport({ _sessionId: sessionId }, update
    ? { reason: "update", update: { from: FROM.slice(0, 7), to: TO.slice(0, 7) } }
    : { reason: "pick up new code", commit: FROM });
}

function bridge(send: (to: string, text: string) => Promise<boolean>, state = "connected") {
  return { getStatus: () => ({ state, botName: "b", botUsername: "b", error: null, allowedChatIds: ["owner"], claimWindowMsRemaining: 0 }), sendMessage: send } as never;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-restart-report-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  startProcess();
  rung = [];
  EventBus.on("inbox:posted", onPosted);
  await helpers.saveSession({ id: CHAT, title: "t", messages: [{ role: "user", content: "update yourself" }, { role: "assistant", content: "On it." }], createdAt: 1, updatedAt: 1 });
});
afterEach(() => {
  EventBus.off("inbox:posted", onPosted);
  for (const id of ["telegram", "discord", "slack", "whatsapp"] as const) setMessagingBridge(id, null);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("where the report goes", () => {
  it.each([
    ["tg-8199987986", { channel: "telegram", target: "8199987986" }],
    ["wa-15551234567", { channel: "whatsapp", target: "15551234567" }],
    ["dc-111111111111111111", { channel: "discord", target: "111111111111111111" }],
    ["sl-U0OWNER01", { channel: "slack", target: "U0OWNER01" }],
    // The desktop, the phone and a spoken turn all run in the chat's own id.
    [CHAT, { channel: "chat", target: CHAT }],
    ["ide-calendar", { channel: "chat", target: "ide-calendar" }],
    // No chat of the owner's behind the request: a job, a worker, a caller's thread.
    ["cron-nightly-1", { channel: "inbox", target: "owner" }],
    ["agent-scout", { channel: "inbox", target: "owner" }],
    ["op_123", { channel: "inbox", target: "owner" }],
    ["peer-office-1", { channel: "inbox", target: "owner" }],
    ["appchat-x-1", { channel: "inbox", target: "owner" }],
    ["", { channel: "inbox", target: "owner" }],
  ])("%s", (sessionId, target) => {
    // A connected bridge takes no request made elsewhere.
    setMessagingBridge("telegram", bridge(async () => true));
    expect(resolveNotifyTarget({ _sessionId: sessionId })).toEqual(target);
  });
});

describe("a request from an app chat", () => {
  it("is reported in that chat once, as the app's words, and rings the phone", async () => {
    const sent = vi.fn(async () => true);
    setMessagingBridge("telegram", bridge(sent));
    askedFrom(CHAT, true);
    writeRestartNotices(300_000);
    startProcess();
    await bootOn(TO);

    expect(texts()).toHaveLength(3);
    expect(texts()[2]).toMatch(/back up, updated to bbbbbbb/);
    expect(isAppWritten(store.load(CHAT)!.messages[2])).toBe(true);
    expect(rung).toEqual(["Local Agent X is back up"]);
    expect(inbox()[0]).toMatchObject({ kind: "agent-message", needsYou: false, link: { sessionId: CHAT } });
    expect(sent).not.toHaveBeenCalled();
    expect(existsSync(marker())).toBe(false);

    startProcess();
    await bootOn(TO);
    expect(texts()).toHaveLength(3);
  });

  it("is on every screen that opens the chat, starts no turn and leaves the chat's context reading standing", async () => {
    const handler = vi.fn(async () => {});
    setChatHandler(handler);
    const session = helpers.getOrCreateSession(CHAT);
    recordSessionContextReading({ id: "op-1", type: "chat_turn", canonical: { sessionId: CHAT } } as never, { promptTokens: 7_000, model: "m", transport: "api" });
    keepSessionContextReading(session);
    await helpers.saveSession(session);
    askedFrom(CHAT, true);
    writeRestartNotices(300_000);
    resetSessionContextReadings();
    startProcess();
    await bootOn(TO);
    expect(store.loadForUI(CHAT)!.messages.at(-1)).toMatchObject({ role: "assistant", content: expect.stringMatching(/updated to bbbbbbb/) });
    expect(sessionContextReading(CHAT, store.load(CHAT))?.promptTokens).toBe(7_000);
    expect(handler).not.toHaveBeenCalled();
  });

  it("the reason, which is a chat's words, stays out of the inbox every chat can recall", async () => {
    askedFrom(CHAT);
    writeRestartNotices(120_000);
    startProcess();
    await bootOn(FROM);
    expect(texts()[2]).toContain("pick up new code");
    expect(JSON.stringify(inbox())).not.toContain("pick up new code");
  });

  it("a crash after the row was saved, before the marker went, repeats neither the row nor the ring", async () => {
    askedFrom(CHAT, true);
    writeRestartNotices(300_000);
    const left = readFileSync(marker(), "utf-8");
    startProcess();
    await bootOn(TO);
    writeFileSync(marker(), left);
    startProcess();
    await bootOn(TO);
    expect(texts()).toHaveLength(3);
    expect(rung).toHaveLength(1);
    expect(existsSync(marker())).toBe(false);
  });

  it("a crash before the row was saved leaves it for the next start, which says what is true then", async () => {
    askedFrom(CHAT, true);
    writeRestartNotices(300_000);
    startProcess();
    const hang = vi.fn(() => new Promise<boolean>(() => {}));
    void bootOn(TO, hang);
    await expect.poll(() => hang.mock.calls.length).toBe(1);
    startProcess();
    await bootOn(FROM);
    expect(texts()).toHaveLength(3);
    expect(texts()[2]).toMatch(/not installed/);
  });

  it("a turn the chat is on after the restart ends first, then the report lands after it", async () => {
    askedFrom(CHAT, true);
    writeRestartNotices(300_000);
    startProcess();
    expect(acquireTurn(CHAT, new AbortController())).toBe(true);
    const reported = bootOn(TO);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(texts()).toHaveLength(2);
    const turn = helpers.getOrCreateSession(CHAT);
    turn.messages.push({ role: "assistant", content: "turn reply" });
    await helpers.saveSession(turn);
    releaseTurn(CHAT);
    await reported;
    expect(texts().slice(2)).toEqual(["turn reply", expect.stringMatching(/updated to bbbbbbb/)]);
  });

  it("is kept when the app goes down another way while the restart waits, and says what is true then", async () => {
    askedFrom(CHAT, true);
    expect(existsSync(marker())).toBe(true);
    startProcess(); // Restart now, a quit or a crash: the waiting restart never ran
    await bootOn(TO);
    expect(texts()[2]).toBe("✅ Local Agent X is back up, updated to bbbbbbb.");
    expect(existsSync(marker())).toBe(false);

    askedFrom(CHAT, true);
    startProcess();
    await bootOn(FROM);
    expect(texts()[3]).toMatch(/not installed\.$/);
  });

  describe("a restart the app could not make", () => {
    const refused = () => restartAndReport(120_000, () => false);

    it("is reported in every place that was told of a report, and not again at a later start", async () => {
      const sent: string[] = [];
      setMessagingBridge("telegram", bridge(async (_to, text) => { sent.push(text); return true; }));
      await bootOn(FROM);
      askedFrom(CHAT, true);
      askedFrom("tg-42");
      askedFrom("cron-nightly-1");
      refused();
      await vi.waitFor(() => expect(existsSync(marker())).toBe(false));
      expect(texts()[2]).toBe("⚠️ Local Agent X could not be restarted: the desktop app did not take the request. The update to bbbbbbb is installed, but it is not running until Local Agent X restarts.");
      expect(isAppWritten(store.load(CHAT)!.messages[2])).toBe(true);
      expect(sent).toEqual([expect.stringMatching(/could not be restarted.*still running as it was.*Restart reason: pick up new code/)]);
      expect(rung.sort()).toEqual(["Local Agent X could not be restarted", "Local Agent X could not be restarted"]);
      expect(JSON.stringify(inbox())).not.toContain("back up");

      startProcess();
      await bootOn(TO);
      expect(texts()).toHaveLength(3);
    });

    it("waits for a messaging app that is not connected, and says what is true when that is", async () => {
      const sent: string[] = [];
      await bootOn(FROM);
      askedFrom("tg-42", true);
      refused();
      const connect = () => { setMessagingBridge("telegram", bridge(async (_to, text) => { sent.push(text); return true; })); return sendRestartPingIfPending("telegram"); };
      const left = readFileSync(marker(), "utf-8");
      await connect();
      expect(sent).toEqual([expect.stringMatching(/could not be restarted/)]);
      // The owner restarted it by hand before Telegram was back.
      sent.length = 0;
      setMessagingBridge("telegram", null);
      writeFileSync(marker(), left);
      startProcess();
      await bootOn(TO);
      await connect();
      expect(sent).toEqual([expect.stringMatching(/^✅ Local Agent X is back up, updated to bbbbbbb/)]);
    });

    it("leaves what an earlier restart still owes", async () => {
      askedFrom("tg-42");
      writeRestartNotices(120_000);
      startProcess();
      await bootOn(FROM);
      const owed = readFileSync(marker(), "utf-8");
      askedFrom(CHAT);
      refused();
      await vi.waitFor(() => expect(texts()).toHaveLength(3));
      await vi.waitFor(() => expect(readFileSync(marker(), "utf-8")).toBe(owed));
    });
  });

  it("no report is promised when the request cannot be written down", () => {
    mkdirSync(marker());
    expect(askForRestartReport({ _sessionId: CHAT }, { reason: "x" })).toBeNull();
  });

  it("the row goes out on the frame that has open windows read the chat again", async () => {
    const listed = vi.fn();
    askedFrom(CHAT, true);
    writeRestartNotices(300_000);
    startProcess();
    helpers = createSessionHelpers({ sessionStore: store, memoryIndex, dataDir: dir, maxCached: 10, onListedChatSaved: listed });
    await bootOn(TO);
    expect(listed).toHaveBeenCalled();
  });

  it("every chat that asked while one restart waited is told", async () => {
    await helpers.saveSession({ id: "chat-2", title: "t", messages: [{ role: "user", content: "restart" }], createdAt: 1, updatedAt: 1 });
    askedFrom("chat-2");
    askedFrom(CHAT, true);
    askedFrom(CHAT); // the same chat again: still one report, and still about the update
    writeRestartNotices(300_000);
    startProcess();
    await bootOn(TO);
    expect(texts("chat-2")).toHaveLength(2);
    expect(texts()).toHaveLength(3);
    expect(texts()[2]).toMatch(/updated to bbbbbbb/);
  });

  it("a deleted chat stays deleted, and an erased one stays gone: the inbox has the report", async () => {
    const session = helpers.getOrCreateSession(CHAT);
    session.removedAt = session.updatedAt = Date.now();
    await helpers.saveSession(session);
    askedFrom(CHAT);
    askedFrom("chat-erased");
    writeRestartNotices(120_000);
    startProcess();
    await bootOn(FROM);
    expect(texts()).toHaveLength(2);
    expect(store.load("chat-erased")).toBeNull();
    expect(inbox()).toHaveLength(2);
    expect(inbox().every((i) => i.link === undefined)).toBe(true);
    expect(existsSync(marker())).toBe(false);
  });
});

describe("a request from a messaging app", () => {
  const TG = "tg-42";

  it("is reported there once, and only once the app is up", async () => {
    const sent = vi.fn(async () => true);
    askedFrom(TG);
    writeRestartNotices(120_000);
    startProcess();
    setMessagingBridge("telegram", bridge(sent));
    await sendRestartPingIfPending("telegram"); // connected before the server listens
    expect(sent).not.toHaveBeenCalled();
    await bootOn(FROM);
    await Promise.all([sendRestartPingIfPending("telegram"), sendRestartPingIfPending("telegram")]);
    expect(sent).toHaveBeenCalledOnce();
    expect(sent.mock.calls[0]).toEqual(["42", expect.stringMatching(/back up/)]);
    expect(inbox()).toHaveLength(0);
    expect(existsSync(marker())).toBe(false);
  });

  it("a second connect still asking for the bridge's status when the first has sent does not send again", async () => {
    const sent = vi.fn(async () => true);
    setMessagingBridge("telegram", bridge(sent, "disconnected"));
    askedFrom(TG);
    writeRestartNotices(120_000);
    startProcess();
    await bootOn(FROM);
    let answerLate!: () => void;
    const late = new Promise<void>((resolve) => { answerLate = resolve; });
    let asks = 0;
    setMessagingBridge("telegram", { sendMessage: sent, getStatus: async () => { if (++asks === 1) await late; return { state: "connected" }; } } as never);
    const slow = sendRestartPingIfPending("telegram");
    await sendRestartPingIfPending("telegram");
    answerLate();
    await slow;
    expect(sent).toHaveBeenCalledOnce();
  });

  it("waits for the bridge to connect", async () => {
    const sent = vi.fn(async () => true);
    setMessagingBridge("telegram", bridge(sent, "disconnected"));
    askedFrom(TG);
    writeRestartNotices(120_000);
    startProcess();
    await bootOn(FROM);
    expect(sent).not.toHaveBeenCalled();
    setMessagingBridge("telegram", bridge(sent));
    await sendRestartPingIfPending("discord");
    expect(sent).not.toHaveBeenCalled();
    await sendRestartPingIfPending("telegram");
    expect(sent).toHaveBeenCalledOnce();
  });

  it("an update undone before the bridge connected is not reported as in", async () => {
    const sent = vi.fn(async () => true);
    askedFrom(TG, true);
    writeRestartNotices(300_000);
    startProcess();
    await bootOn(TO); // no bridge yet
    startProcess();
    setMessagingBridge("telegram", bridge(sent));
    await bootOn(FROM);
    expect(sent).toHaveBeenCalledOnce();
    expect(sent.mock.calls[0]).toEqual(["42", expect.stringMatching(/not installed/)]);
  });

  it("a second request keeps the first one's result that is still to be sent", async () => {
    const sent = vi.fn(async () => true);
    askedFrom(TG, true);
    writeRestartNotices(300_000);
    startProcess();
    await bootOn(TO); // no bridge yet
    askedFrom(TG);
    writeRestartNotices(120_000);
    startProcess();
    setMessagingBridge("telegram", bridge(sent));
    await bootOn(TO);
    const said = sent.mock.calls.map((call) => String((call as unknown[])[1]));
    expect(said).toHaveLength(2);
    expect(said.filter((text) => text.includes("updated to bbbbbbb"))).toHaveLength(1);
    expect(said.filter((text) => text.includes("pick up new code"))).toHaveLength(1);
  });

  // 2026-12-30, on CI: both fell in one millisecond, were taken for one, and only one was sent.
  it.each([["tg-42"], [CHAT], ["cron-nightly-1"]])("two requests made at the same instant are two reports (%s)", async (from) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      const sent = vi.fn(async () => true);
      askedFrom(from, true);
      writeRestartNotices(300_000);
      startProcess();
      // The server went down again before it reported the first.
      await reportRestart({ addRow: helpers.appendAssistantRowOnce, runningCommit: () => Promise.reject(new Error("went down")), includesCommit: async () => null }).catch(() => {});
      askedFrom(from);
      writeRestartNotices(120_000);
      startProcess();
      setMessagingBridge("telegram", bridge(sent));
      await bootOn(TO);
      const said = from === CHAT ? texts().slice(2) : from.startsWith("tg-") ? sent.mock.calls.map((call) => String((call as unknown[])[1])) : inbox();
      expect(said).toHaveLength(2);
      expect(existsSync(marker())).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it("a crash during the send, or a send that failed, is not sent again: the inbox has it", async () => {
    let sends = 0;
    setMessagingBridge("telegram", bridge(() => { sends++; return new Promise<boolean>(() => {}); }));
    askedFrom(TG);
    writeRestartNotices(120_000);
    startProcess();
    void bootOn(FROM);
    await expect.poll(() => sends).toBe(1);
    startProcess();
    await bootOn(FROM);
    expect(sends).toBe(1);
    expect(inbox()).toHaveLength(1);

    setMessagingBridge("slack", bridge(async () => false));
    askedFrom("sl-U1");
    writeRestartNotices(120_000);
    startProcess();
    await bootOn(FROM);
    expect(inbox()).toHaveLength(2);
    expect(existsSync(marker())).toBe(false);
  });
});

describe("the marker file", () => {
  it("one an older version wrote is still reported, without vouching for its version", async () => {
    const sent = vi.fn(async () => true);
    setMessagingBridge("telegram", bridge(sent));
    writeFileSync(marker(), JSON.stringify({ channel: "telegram", target: "42", reason: "update to bbbbbbb", requestedAt: Date.now(), deadlineMs: Date.now() + 1000 }));
    await bootOn(FROM);
    expect(sent.mock.calls[0]).toEqual(["42", expect.stringContaining("Restart reason: update to bbbbbbb")]);
  });

  it.each(["{ not json", "null", "[]", '{"channel":"fax","target":"1"}', '{"channel":"chat"}'])("%s is ignored", async (content) => {
    writeFileSync(marker(), content);
    await expect(bootOn(FROM)).resolves.toBeUndefined();
    expect(inbox()).toHaveLength(0);
  });
});

describe("what the report says", () => {
  const n: RestartNotice = { channel: "chat", target: CHAT, reason: "update", requestedAt: 1000, deadlineMs: 301_000, update: { from: FROM.slice(0, 7), to: TO.slice(0, 7) } };
  const plain: RestartNotice = { ...n, update: undefined, commit: FROM };
  it.each<[string, RestartNotice, string | null, boolean, number, RegExp, (boolean | null)?]>([
    ["updated", n, TO, false, 16_000, /^✅ .*back up, updated to bbbbbbb\. \(15s\)$/],
    ["booted on the old version", n, FROM, false, 16_000, /^⚠️ .*version it had before \(aaaaaaa\)\. The update to bbbbbbb was undone and is not installed/],
    ["interrupted and rolled back", n, FROM, true, 16_000, /was interrupted and undone and is not installed/],
    ["rolled back with no version on record", { ...n, update: { from: "", to: TO.slice(0, 7) } }, null, true, 16_000, /interrupted and undone/],
    ["on a later commit that holds the update", n, OTHER, false, 16_000, /^✅ .*back up, updated to bbbbbbb \(now on ccccccc, which includes it\)\./, true],
    ["on a commit without it", n, OTHER, false, 16_000, /^⚠️ .*on ccccccc, which does not include the update to bbbbbbb/, false],
    ["on another commit, where git cannot tell", n, OTHER, false, 16_000, /^Local Agent X is back up, on ccccccc\. Whether that includes the update to bbbbbbb could not be checked/],
    ["no version named by the update", { ...n, update: { from: "", to: "" } }, OTHER, false, 16_000, /^Local Agent X is back up, on ccccccc\. Whether that includes the update could not be checked/],
    ["version unreadable", n, null, false, 16_000, /^⚠️ .*could not be read/],
    ["late", n, TO, false, 601_000, /took 10 min, longer than expected/],
    ["a plain restart", plain, FROM, false, 16_000, /^✅ .*back up\. \(15s\)$/],
    ["a restart that came back on other code", plain, OTHER, false, 16_000, /^⚠️ .*on ccccccc\. It was on aaaaaaa when the restart was asked for/],
  ])("%s", (_name, notice, commit, interrupted, now, says, includes = null) => {
    expect(restartOutcome({ ...notice, backAt: now }, { commit, interrupted, includes })).toMatch(says);
  });

  it("an update boot recovery undid is told as that", async () => {
    askedFrom(CHAT, true);
    writeRestartNotices(300_000);
    recordInterruptedUpdate(dir, { targetVersion: TO, previousVersion: FROM, undoneAt: "now" });
    startProcess();
    await bootOn(FROM);
    expect(texts()[2]).toMatch(/interrupted and undone/);
  });
});

describe("restart tool — desktop guard", () => {
  it("refuses cleanly when not running under the desktop app", async () => {
    // LAX_DESKTOP_BRIDGE is unset in tests → desktopBridgeAvailable() is false.
    const r = await restart.execute({ reason: "test" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/desktop app|manually/i);
  });
});
