// @vitest-environment happy-dom
//
// A checkpoint-stopped op reaches the browser as bg_op_completed status
// `partial` (session-bridge-observer.ts). The chat card used to fall through
// its completed/failed ternary and label the op "cancelled" — telling the
// user someone had cancelled a worker nobody touched — and the OS toast said
// "Worker finished" for work that was not finished.
//
// The status TOKEN stays a bare word (`partial`): it is the card's CSS class
// (.agent-feed-card.partial, amber) and its terminal key (a finished op must
// fold and lose its pause/redirect/cancel controls). The human label
// "stopped (unfinished)" is derived from the token at render time, on both
// the initial render and updateAgentFeed's live status rewrite, so the two
// paths cannot disagree.
//
// Both files are classic browser global-scripts, evaluated in a Function
// factory with the globals they reach for passed in (the pattern of
// chat-ws-bg-op-completed-headless.test.ts and agent-card-handlers.test.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const bgSource = readFileSync(join(process.cwd(), "public/js/chat-ws-handler-bg-ops.js"), "utf8");
const escSource = readFileSync(join(process.cwd(), "public/js/shared-escape.js"), "utf8");
const renderSource = readFileSync(join(process.cwd(), "public/js/chat-agent-feeds-render.js"), "utf8");
const feedsSource = readFileSync(join(process.cwd(), "public/js/chat-agent-feeds.js"), "utf8");
const ambientSource = readFileSync(join(process.cwd(), "public/js/chat-agent-feeds-ambient.js"), "utf8");
const jobsSource = readFileSync(join(process.cwd(), "public/js/chat-agent-feeds-jobs.js"), "utf8");
const syncSource = readFileSync(join(process.cwd(), "public/js/chat-agent-feeds-sync.js"), "utf8");

function loadBgOps() {
  const addAgentFeed = vi.fn();
  const updateAgentFeed = vi.fn();
  const showNotification = vi.fn();
  const factory = new Function(
    "addAgentFeed", "updateAgentFeed", "removeAgentFeed", "setTimeout", "showNotification",
    `
    var window = { desktop: { showNotification: showNotification } };
    var activeChat = null;
    var ChatStreamStore = { setSidebarActive: function() {} };
    var renderSidebar = function() {};
    var agentFeedsData = {};
    ${bgSource}
    return { dispatchBgOpEventChecked: dispatchBgOpEventChecked, bgOpCardStatus: bgOpCardStatus, bgOpToastTitle: bgOpToastTitle };
    `,
  );
  const api = factory(addAgentFeed, updateAgentFeed, vi.fn(), vi.fn(), showNotification) as {
    dispatchBgOpEventChecked: (msg: unknown) => boolean | null;
    bgOpCardStatus: (status: unknown) => string;
    bgOpToastTitle: (status: unknown) => string;
  };
  return { ...api, addAgentFeed, updateAgentFeed, showNotification };
}

function loadRender() {
  // eslint-disable-next-line no-new-func
  const factory = new Function(escSource + "\n" + renderSource + "\n" + ambientSource + "\n" + jobsSource + "\nreturn { renderAgentCard, renderTaskCard, jobOutcome, isTerminalStatus };");
  return factory() as {
    renderAgentCard: (agent: Record<string, unknown>) => string;
    renderTaskCard: (agent: Record<string, unknown>, now: number, expanded?: boolean) => string;
    jobOutcome: (status: string) => { label: string; cls: string };
    isTerminalStatus: (status: unknown) => boolean;
  };
}

const completed = (status: string) => ({
  sessionId: "chat-1",
  event: { type: "bg_op_completed", opId: "op-p", status, summary: "PARTIAL — child op op-p stopped at a checkpoint", filesChanged: [] },
});

describe("bg_op_completed status partial — the chat card says stopped (unfinished), never cancelled", () => {
  it("maps every terminal status to its card token; partial is its own token, unknown falls to cancelled", () => {
    const h = loadBgOps();
    expect(h.bgOpCardStatus("completed")).toBe("completed");
    expect(h.bgOpCardStatus("failed")).toBe("failed");
    expect(h.bgOpCardStatus("partial")).toBe("partial");
    expect(h.bgOpCardStatus("cancelled")).toBe("cancelled");
    expect(h.bgOpCardStatus("bogus")).toBe("cancelled");
  });

  it("a partial completion flips the card to `partial` and toasts 'Worker stopped (unfinished)'", () => {
    const h = loadBgOps();
    expect(h.dispatchBgOpEventChecked(completed("partial"))).toBe(true);
    expect(h.addAgentFeed).toHaveBeenCalledWith(expect.objectContaining({ id: "op-p", status: "partial" }));
    expect(h.updateAgentFeed).toHaveBeenCalledWith("op-p", {
      status: "partial",
      output: "PARTIAL — child op op-p stopped at a checkpoint",
    });
    expect(h.showNotification).toHaveBeenCalledWith("Worker stopped (unfinished)", "PARTIAL — child op op-p stopped at a checkpoint", "chat-1");
  });

  it("the other terminal statuses keep the 'Worker finished' toast", () => {
    const h = loadBgOps();
    for (const status of ["completed", "failed", "cancelled"]) expect(h.bgOpToastTitle(status)).toBe("Worker finished");
    expect(h.bgOpToastTitle("partial")).toBe("Worker stopped (unfinished)");
  });
});

describe("agent card — the partial token renders as a terminal, amber-classed task labelled Stopped", () => {
  it("jobOutcome: the four terminal labels; partial is Stopped, never a fraction of something", () => {
    const r = loadRender();
    expect(r.jobOutcome("completed")).toEqual({ label: "Completed", cls: "ok" });
    expect(r.jobOutcome("failed")).toEqual({ label: "Failed", cls: "failed" });
    expect(r.jobOutcome("cancelled")).toEqual({ label: "Cancelled", cls: "cancelled" });
    expect(r.jobOutcome("partial")).toEqual({ label: "Stopped", cls: "partial" });
  });

  it("partial is terminal: the task carries the .partial class, shows the label and no live controls", () => {
    const r = loadRender();
    expect(r.isTerminalStatus("partial")).toBe(true);
    const html = r.renderTaskCard({ id: "op-p", name: "Worker: op-p", status: "partial", output: "" }, Date.now());
    expect(html).toContain('class="job-task partial"');
    expect(html).toContain('class="agent-feed-card partial"');
    expect(html).toContain('data-terminal="1"');
    expect(html).toContain(">Stopped<");
    expect(html).not.toContain(">partial<");
    for (const action of ["pause", "redirect", "cancel"]) expect(html).not.toContain(`data-agent-action="${action}"`);
  });

  it("the live status change in updateAgentFeed rebuilds the list with the same label", () => {
    // chat-agent-feeds.js reaches for the layout and render helpers at call
    // time; feed it the real sources and a real list, then flip the status.
    document.body.innerHTML = '<span id="agent-count"></span><div id="agent-feeds-list"></div>';
    const factory = new Function(
      "document",
      "var agentFeedsData = {}; var agentFeedsOpen = false; var agentFeedsAutoOpen = false; var setInterval = function() {};\n"
        + escSource + "\n" + renderSource + "\n" + ambientSource + "\n" + jobsSource + "\n" + feedsSource + "\n" + syncSource
        + "\nreturn { updateAgentFeed, addAgentFeed, agentFeedsData };",
    );
    const api = factory(document) as {
      updateAgentFeed: (id: string, u: Record<string, unknown>) => void;
      addAgentFeed: (a: Record<string, unknown>) => void;
      agentFeedsData: Record<string, Record<string, unknown>>;
    };
    api.addAgentFeed({ id: "op-live", name: "Worker: op-live", status: "working", output: "", startedAt: Date.now() - 5000 });
    expect(document.getElementById("agent-count")!.textContent).toBe("1");
    api.updateAgentFeed("op-live", { status: "partial", output: "PARTIAL — stopped" });
    const card = document.getElementById("agent-card-op-live")!;
    expect(card.className).toContain("agent-feed-card partial");
    expect(card.getAttribute("data-terminal")).toBe("1");
    const row = document.getElementById("agent-row-op-live")!;
    expect(row.className).toContain("job-task partial");
    expect(row.querySelector(".job-row-status")!.textContent).toBe("Stopped");
    // Finished work leaves the live count and lands in the drawer.
    expect(document.getElementById("agent-count")!.textContent).toBe("0");
    expect(document.querySelector(".job-finished-title")!.textContent).toContain("Finished 1");
    expect(api.agentFeedsData["op-live"].endedAt).toBeTypeOf("number");
  });
});

describe("the CSS carries a partial rule distinct from failed and cancelled", () => {
  it(".agent-feed-card.partial is amber (var(--warn)), not danger or muted", () => {
    const css = readFileSync(join(process.cwd(), "public/css/app.css"), "utf8");
    expect(css).toMatch(/\.agent-feed-card\.partial\{border-left-color:var\(--warn\)/);
    expect(css).toMatch(/\.job-task\.paused,\.job-task\.partial\{border-left-color:var\(--warn\)/);
    expect(css).toMatch(/\.job-row-status\.partial,\.job-row-status\.paused\{color:var\(--warn\)/);
  });
});

// ── Reconnect must not re-label a partial card ─────────────────────────────
//
// A checkpoint-stopped op is released from its session on terminal, so it is
// never in `session_snapshot.liveOpIds` — and that snapshot is sent on EVERY
// subscribe (chat-ws/message-router.ts). reconcileSessionSnapshot used to skip
// only an inline done/failed/cancelled list, so every reconnect flipped a
// `partial` card to "done" (and the stuck-worker watchdog + onopen replay in
// chat-ws.js kept firing reconnect_op for it forever). All four sites now read
// the ONE terminal set, isTerminalStatus (chat-agent-feeds-render.js).
const handlerSource = readFileSync(join(process.cwd(), "public/js/chat-ws-handler.js"), "utf8");
const wsSource = readFileSync(join(process.cwd(), "public/js/chat-ws.js"), "utf8");
// The stuck-stream/worker watchdog is its own module and reads
// the socket through window.chatWs, which chat-ws.js defines — so it has to be
// evaluated in the same scope, after it, exactly as app.html orders them.
const watchdogSource = readFileSync(join(process.cwd(), "public/js/chat-ws-watchdog.js"), "utf8");

type Feed = Record<string, Record<string, unknown>>;

function loadHandler(agentFeedsData: Feed) {
  const updateAgentFeed = vi.fn();
  const factory = new Function("agentFeedsData", "updateAgentFeed", `
    var window = {};
    ${escSource}
    ${renderSource}
    ${handlerSource}
    return { reconcileSessionSnapshot };
  `);
  const api = factory(agentFeedsData, updateAgentFeed) as { reconcileSessionSnapshot: (msg: unknown) => void };
  return { ...api, updateAgentFeed };
}

function loadWs(agentFeedsData: Feed) {
  const sockets: Array<{ sent: string[]; onopen: (() => void) | null }> = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: unknown = null;
    onclose: unknown = null;
    onerror: unknown = null;
    constructor() { sockets.push(this); }
    send(s: string) { this.sent.push(s); }
    close() { /* never */ }
  }
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const factory = new Function(
    "WebSocket", "agentFeedsData", "setInterval", "setTimeout", "location", "window",
    "ChatStreamStore", "AUTH_TOKEN", "API", "activeChat", "handleChatWsMessage", "rediscoverPendingApprovals",
    `
    ${escSource}
    ${renderSource}
    ${wsSource}
    ${watchdogSource}
    return { connectChatWs };
    `,
  );
  const api = factory(
    FakeWebSocket, agentFeedsData,
    (fn: () => void, ms: number) => { intervals.push({ fn, ms }); return 0; },
    () => 0,
    { host: "localhost" }, {},
    { inflightOps: () => [], bumpActivity: () => {}, endTurn: () => {} },
    "tok", "", null, () => {}, () => Promise.resolve(),
  ) as { connectChatWs: () => void };
  const watchdog = intervals.find((i) => i.ms === 15_000)!;
  return { ...api, sockets, watchdog };
}

const frames = (sent: string[]) => sent.map((s) => JSON.parse(s) as { type: string; opId?: string });

// The session snapshot's liveOpIds is the chat's canonical ops only: a build
// orchestrator and a named agent's card (keyed by its agent id) are never in
// it, so ending every other card ended running builds on each chat open
// (label-check, 2026-11-23). Which cards are alive is workers_snapshot's call.
describe("session_snapshot reconcile — never ends a worker card", () => {
  it("leaves every card as it is, running orchestrators and agents included", () => {
    const feeds: Feed = {
      opPartial: { sessionId: "chat-1", status: "partial" },
      opWorking: { sessionId: "chat-1", status: "working" },
      op_orchestrator: { sessionId: "chat-1", status: "working", type: "orchestrator" },
      "field-agent-4-x": { sessionId: "chat-1", status: "working" },
    };
    const h = loadHandler(feeds);
    h.reconcileSessionSnapshot({ sessionId: "chat-1", liveOpIds: [] });
    expect(h.updateAgentFeed).not.toHaveBeenCalled();
  });
});

// A worker card is never replayed with reconnect_op: the replay feeds the chat
// stream of the card's session, never the card, and a build orchestrator or a
// named agent has no op event log, so every quiet spell drew "reconnect_op
// failed: unknown_op" over the chat (label-check, 2026-11-23). A quiet card is
// checked against the live worker set instead; a stopped card asks nothing.
describe("chat-ws.js — a quiet worker card asks for the live worker set, never a replay", () => {
  const stale = Date.now() - 10 * 60_000;
  const types = (sent: string[]) => frames(sent).map((f) => f.type);

  it("the watchdog asks once for the live set when a working card goes quiet, and leaves its activity alone", () => {
    const feeds: Feed = {
      op_orchestrator: { sessionId: "chat-1", status: "working", type: "orchestrator", lastActivityMs: stale },
      "field-agent-7-x": { sessionId: "chat-1", status: "working", lastActivityMs: stale },
    };
    const w = loadWs(feeds);
    w.connectChatWs();
    const ws = w.sockets[0];
    ws.sent.length = 0;
    w.watchdog.fn();
    expect(types(ws.sent)).toEqual(["workers_list"]);
    expect(feeds.op_orchestrator.lastActivityMs).toBe(stale);
    // The next scan, 15s on, does not ask again.
    ws.sent.length = 0;
    w.watchdog.fn();
    expect(types(ws.sent)).toEqual([]);
  });

  it("a stopped card asks nothing", () => {
    const w = loadWs({ opPartial: { sessionId: "chat-1", status: "partial", lastActivityMs: stale } });
    w.connectChatWs();
    const ws = w.sockets[0];
    ws.sent.length = 0;
    w.watchdog.fn();
    expect(types(ws.sent)).toEqual([]);
  });

  it("connecting replays no worker card", () => {
    const w = loadWs({
      opPartial: { sessionId: "chat-1", status: "partial", lastActivityMs: stale },
      op_orchestrator: { sessionId: "chat-1", status: "working", type: "orchestrator", lastActivityMs: stale },
    });
    w.connectChatWs();
    const ws = w.sockets[0];
    ws.onopen!();
    expect(types(ws.sent)).not.toContain("reconnect_op");
  });
});
