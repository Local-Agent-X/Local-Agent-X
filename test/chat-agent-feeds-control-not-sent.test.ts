// @vitest-environment happy-dom
//
// Pause, Resume and Cancel on a worker card only show the new state when the
// frame was handed to an open chat socket. They used to update the card
// whatever sendChatWsControl answered, so a Cancel clicked while reconnecting
// read "cancelled" and removed the card of a worker that was still running.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const read = (f: string) => readFileSync(join(process.cwd(), "public/js", f), "utf8");
const sources = [
  "shared-escape.js", "chat-agent-feeds-render.js", "chat-agent-feeds-ambient.js", "chat-agent-feeds-jobs.js",
  "chat-agent-feeds.js", "chat-agent-feeds-actions.js", "chat-agent-feeds-sync.js",
].map(read);

type Rec = Record<string, unknown>;
interface Panel {
  addAgentFeed: (a: Rec) => void;
  updateAgentFeed: (id: string, u: Rec) => void;
  data: Record<string, Rec>;
}

// The delegated listeners of this load only, so an earlier load's never fire.
let clickListeners: Array<(e: unknown) => void> = [];
const doc = new Proxy(document, {
  get(target, key) {
    if (key === "addEventListener") return (type: string, fn: (e: unknown) => void) => { if (type === "click") clickListeners.push(fn); };
    const v = Reflect.get(target, key);
    return typeof v === "function" ? v.bind(target) : v;
  },
});

function load(): Panel {
  clickListeners = [];
  document.body.innerHTML = '<span id="agent-count"></span><div id="agent-feeds-list"></div>';
  const factory = new Function("document", [
    "var agentFeedsData = {}; var agentFeedsOpen = false; var agentFeedsAutoOpen = false;",
    ...sources,
    "return { addAgentFeed, updateAgentFeed, data: agentFeedsData };",
  ].join("\n"));
  return factory(doc) as Panel;
}

const ID = "op_w1";
const EARLIER = "▶ started\n";
const win = window as unknown as { sendChatWsControl?: (p: Rec) => boolean };
let sent: Rec[] = [];
const socketUp = () => { win.sendChatWsControl = (p) => { sent.push(p); return true; }; };
const socketDown = () => { win.sendChatWsControl = () => false; };
const helperMissing = () => { delete win.sendChatWsControl; };

const card = () => document.getElementById(`agent-card-${ID}`);
const latest = () => card()!.querySelector(".worker-latest")!.textContent;
const activity = () => document.querySelector(`#agent-row-${ID} .job-task-activity`)!.textContent;

function click(action: string): void {
  const btn = card()!.querySelector(`[data-agent-action="${action}"]`);
  expect(btn, `${action} button on the card`).not.toBeNull();
  for (const fn of clickListeners) fn({ target: btn });
}

function panelWith(status: string): Panel {
  const p = load();
  p.addAgentFeed({ id: ID, name: "Worker", type: "freeform", status, output: EARLIER, startedAt: Date.now() });
  return p;
}

const CONTROLS = [
  { action: "pause", before: "working", after: "paused", note: "Pause not sent: connection down. Try again when it is back." },
  { action: "resume", before: "paused", after: "working", note: "Resume not sent: connection down. Try again when it is back." },
  { action: "cancel", before: "working", after: "cancelled", note: "Cancel not sent: connection down. Try again when it is back." },
];

beforeEach(() => { vi.useFakeTimers(); sent = []; });
afterEach(() => { vi.useRealTimers(); helperMissing(); });

describe.each(CONTROLS)("$action on a worker card", ({ action, before, after, note }) => {
  it("sends the frame and shows the new state when the socket is open", () => {
    socketUp();
    const p = panelWith(before);
    click(action);
    expect(sent).toEqual([{ type: "agent-control", agentId: ID, action }]);
    expect(p.data[ID].status).toBe(after);
    expect(p.data[ID].output).toBe(EARLIER);

    vi.advanceTimersByTime(1499);
    expect(card()).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(card() === null).toBe(action === "cancel");
  });

  it.each([["the socket is down", socketDown], ["there is no send helper", helperMissing]])(
    "keeps the state and the card, and says so on it, when %s", (_why, arrange) => {
      arrange();
      const p = panelWith(before);
      click(action);
      expect(latest()).toBe(note);
      // The collapsed task card cuts its line at 60 characters: all of it fits.
      if (before === "working") expect(activity()).toBe(note);

      vi.advanceTimersByTime(5000);
      expect(p.data[ID].status).toBe(before);
      expect(card()!.classList.contains(before)).toBe(true);
      expect(latest()).toBe(note);
    });

  it("a second failed click replaces the note instead of stacking it", () => {
    socketDown();
    const p = panelWith(before);
    click(action);
    click(action);
    expect(p.data[ID].output).toBe(`${EARLIER}${note}\n`);
  });

  it("works on the next click once the socket is back, and drops the note", () => {
    socketDown();
    const p = panelWith(before);
    click(action);
    p.updateAgentFeed(ID, { output: "✓ turn 1 · read\n" });
    socketUp();
    click(action);
    expect(sent).toEqual([{ type: "agent-control", agentId: ID, action }]);
    expect(p.data[ID].status).toBe(after);
    expect(card()!.textContent).not.toContain("not sent");
    expect(p.data[ID].output).toBe(`${EARLIER}✓ turn 1 · read\n`);

    vi.advanceTimersByTime(1500);
    expect(card() === null).toBe(action === "cancel");
  });
});

it("the not-sent note does not count as the worker being active", () => {
  socketDown();
  const p = panelWith("working");
  const heard = p.data[ID].lastActivityMs;
  p.data[ID].awaitingModel = true;
  vi.advanceTimersByTime(60_000);
  click("cancel");
  expect(p.data[ID].lastActivityMs).toBe(heard);
  expect(p.data[ID].awaitingModel).toBe(true);
});
