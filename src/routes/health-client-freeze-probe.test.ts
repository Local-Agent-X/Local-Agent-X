/**
 * The renderer freeze probe (public/js/perf-longtask.js) — the instrument every
 * "the UI locked up" investigation depends on.
 *
 * It is asserted by EXECUTION, not by source text, because all three defects it
 * shipped with were logic, not wording: a backgrounded window's clamped timers
 * read as 59-second freezes, a flat per-session report cap went permanently
 * silent once spent, and a failed POST dropped its batch. Together they meant
 * server.log held 320 throttle artifacts out of 401 reports and nothing at all
 * from the window the user was actually complaining about.
 *
 * The file is a self-contained IIFE over a handful of globals, so a vm context
 * with driven time and a captured interval is enough to test it honestly.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../../public/js/perf-longtask.js", import.meta.url), "utf8");

interface Harness {
  /** Run one watchdog tick, advancing the fake clock by `elapsedMs` first. */
  tick(elapsedMs: number): void;
  /** Fire the earliest pending timer (the batch flush). */
  runNextTimer(): Promise<void>;
  setHidden(hidden: boolean): void;
  /** Entries the probe has POSTed, flattened across batches. */
  posted: Array<{ kind: string; ms: number }>;
  /** Every stall the probe recorded locally, reported or not. */
  log(): Array<{ kind: string; ms: number }>;
  pendingTimers(): number;
  /** Make the next POST fail; `undefined` restores success. */
  failNextPost(mode?: "reject" | "500"): void;
  /** Deliver performance entries of `type` (needs `observers`). */
  emit(type: string, entries: unknown[]): void;
  /** Move both clocks without running the watchdog. */
  advance(ms: number): void;
  /** Dispatch a DOM event of `type` to the probe's document listeners. */
  fire(type: string, event: Record<string, unknown>): void;
  /** Set what has keyboard focus on the page. */
  focus(el: unknown): void;
}

function loadProbe(opts: { observers?: boolean } = {}): Harness {
  let nowMs = 0;
  // The drift watchdog measures with performance.now(); the report window is
  // wall-clock (Date.now()). Both advance together so a driven tick moves both.
  let wallMs = Date.now();
  const FakeDate = class extends Date {
    static now(): number {
      return wallMs;
    }
  };
  let tickFn: (() => void) | null = null;
  const timers: Array<{ id: number; fn: () => void; at: number }> = [];
  let nextTimerId = 1;
  const visibility: Array<() => void> = [];
  const posted: Array<{ kind: string; ms: number }> = [];
  let failMode: "reject" | "500" | undefined;

  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const doc = {
    hidden: false,
    activeElement: null as unknown,
    addEventListener(ev: string, fn: (e: unknown) => void) {
      if (ev === "visibilitychange") visibility.push(fn as () => void);
      else docListeners.set(ev, [...(docListeners.get(ev) ?? []), fn]);
    },
  };

  const ctx: Record<string, unknown> = {
    document: doc,
    performance: { now: () => nowMs },
    // The watchdog installs exactly one interval; capture it so ticks are driven.
    setInterval: (fn: () => void) => {
      tickFn = fn;
      return { unref() {} };
    },
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.push({ id, fn, at: nowMs + ms });
      return id;
    },
    clearTimeout: (id: number) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    console: { warn() {}, info() {}, log() {} },
    AUTH_TOKEN: "test-token",
    Date: FakeDate,
    JSON,
    Math,
    fetch: (_url: string, init: { body: string }) => {
      if (failMode === "reject") {
        failMode = undefined;
        return Promise.reject(new Error("server wedged"));
      }
      if (failMode === "500") {
        failMode = undefined;
        return Promise.resolve({ status: 503 });
      }
      const body = JSON.parse(init.body) as { entries: Array<{ kind: string; ms: number }> };
      posted.push(...body.entries);
      return Promise.resolve({ status: 200 });
    },
  };
  // Performance timeline: off by default (the drift watchdog alone); with
  // `observers`, a stand-in that lets a test deliver entries by type.
  const observerByType = new Map<string, (list: { getEntries(): unknown[] }) => void>();
  if (opts.observers) {
    ctx.location = { href: "http://127.0.0.1:7007/", origin: "http://127.0.0.1:7007" };
    ctx.URL = URL;
    ctx.PerformanceObserver = class {
      static supportedEntryTypes = ["longtask", "long-animation-frame", "event"];
      constructor(private readonly cb: (list: { getEntries(): unknown[] }) => void) {}
      observe(o: { type?: string; entryTypes?: string[] }) {
        for (const t of o.entryTypes ?? [o.type ?? ""]) observerByType.set(t, this.cb);
      }
    };
  }
  ctx.window = ctx;
  ctx.globalThis = ctx;

  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);

  return {
    tick(elapsedMs: number) {
      nowMs += elapsedMs;
      wallMs += elapsedMs;
      tickFn?.();
    },
    async runNextTimer() {
      const next = timers.shift();
      if (!next) return;
      next.fn();
      // Let the POST's promise callbacks settle.
      await Promise.resolve();
      await Promise.resolve();
    },
    setHidden(hidden: boolean) {
      doc.hidden = hidden;
      for (const fn of visibility) fn();
    },
    posted,
    log: () => (ctx.window as { __laxFreezeLog: Array<{ kind: string; ms: number }> }).__laxFreezeLog,
    pendingTimers: () => timers.length,
    emit(type: string, entries: unknown[]) {
      observerByType.get(type)?.({ getEntries: () => entries });
    },
    failNextPost(mode: "reject" | "500" = "reject") {
      failMode = mode;
    },
    advance(ms: number) {
      nowMs += ms;
      wallMs += ms;
    },
    fire(type: string, event: Record<string, unknown>) {
      for (const fn of docListeners.get(type) ?? []) fn(event);
    },
    focus(el: unknown) {
      doc.activeElement = el;
    },
  };
}

// TICK is 1000ms and THRESHOLD 800ms, so a 1000ms interval that takes 3000ms of
// wall clock is a ~2000ms block.
const FREEZE_TICK = 3_000;
const QUIET_TICK = 1_000;

describe("renderer freeze probe: what it reports", () => {
  it("records a real block while the window is visible", () => {
    const h = loadProbe();
    h.tick(FREEZE_TICK);
    expect(h.log()).toHaveLength(1);
    expect(h.log()[0].kind).toBe("freeze");
    expect(h.log()[0].ms).toBe(2_000);
  });

  it("does not report a quiet tick", () => {
    const h = loadProbe();
    h.tick(QUIET_TICK);
    expect(h.log()).toHaveLength(0);
  });

  // The 59-second artifact. A hidden window has its timers clamped to roughly
  // one firing per minute; the old watchdog read that as a 59s freeze and filed
  // one every minute for as long as the window stayed in the background.
  it("ignores clamped ticks while the window is hidden", () => {
    const h = loadProbe();
    h.setHidden(true);
    for (let i = 0; i < 5; i++) h.tick(60_000);
    expect(h.log()).toHaveLength(0);
  });

  // The tick that straddles the unhide is throttled for part of its span, so it
  // carries no information either — sampling document.hidden at tick time alone
  // would have let this one through.
  it("ignores the tick spanning an unhide, then measures normally", () => {
    const h = loadProbe();
    h.setHidden(true);
    h.tick(60_000);
    h.setHidden(false);
    h.tick(60_000); // straddles hidden→visible: discarded
    expect(h.log()).toHaveLength(0);
    h.tick(FREEZE_TICK); // fully visible: real evidence again
    expect(h.log()).toHaveLength(1);
  });
});

describe("renderer freeze probe: delivery", () => {
  it("posts a recorded stall to the intake", async () => {
    const h = loadProbe();
    h.tick(FREEZE_TICK);
    await h.runNextTimer();
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0].ms).toBe(2_000);
  });

  // The batch used to be spliced out of the queue before the POST, with an empty
  // catch — so reports were lost precisely when the server was wedged, which is
  // the one case the probe exists to capture.
  it("keeps a batch the server could not accept and delivers it on retry", async () => {
    const h = loadProbe();
    h.tick(FREEZE_TICK);
    h.failNextPost("reject");
    await h.runNextTimer();
    expect(h.posted).toHaveLength(0);
    expect(h.pendingTimers()).toBeGreaterThan(0); // retry armed

    await h.runNextTimer();
    expect(h.posted).toHaveLength(1);
  });

  it("retries a 5xx from a server that is only just coming back", async () => {
    const h = loadProbe();
    h.tick(FREEZE_TICK);
    h.failNextPost("500");
    await h.runNextTimer();
    expect(h.posted).toHaveLength(0);
    await h.runNextTimer();
    expect(h.posted).toHaveLength(1);
  });

  // The cap is a rolling window, not a session total. Spent report budget used to
  // silence the probe for the rest of the window's life — visible in server.log
  // as per-day counts landing on exact multiples of the old cap (40/80/120).
  it("still has report budget for a freeze happening now", async () => {
    const h = loadProbe();
    // Burn well past the old 40-report session cap.
    for (let i = 0; i < 60; i++) {
      h.tick(FREEZE_TICK);
      await h.runNextTimer();
    }
    const before = h.posted.length;
    // A later window reports again rather than staying silent forever.
    h.tick(10 * 60 * 1000 + 1_000);
    h.tick(FREEZE_TICK);
    await h.runNextTimer();
    expect(h.posted.length).toBeGreaterThan(before);
  });

  it("bounds how many reports one window can send", async () => {
    const h = loadProbe();
    for (let i = 0; i < 60; i++) {
      h.tick(FREEZE_TICK);
      await h.runNextTimer();
    }
    // 40 per 10-minute window (one stall can yield longtask, freeze, frame
    // and input entries); the ticks above span far less than that.
    expect(h.posted.length).toBeLessThanOrEqual(40);
    // Local evidence is still complete regardless of what was shipped.
    expect(h.log().length).toBeGreaterThan(h.posted.length);
  });
});

describe("renderer freeze probe: what blocked the page", () => {
  it("records the scripts a long frame ran, longest first", () => {
    const h = loadProbe({ observers: true });
    h.emit("long-animation-frame", [{
      duration: 6100, blockingDuration: 6050, startTime: 0, renderStart: 6080,
      scripts: [
        { duration: 200, invoker: "TimerHandler:setTimeout", invokerType: "user-callback", sourceURL: "http://127.0.0.1:7007/js/a.js", sourceFunctionName: "small", sourceCharPosition: 10 },
        { duration: 5800, forcedStyleAndLayoutDuration: 3000, invoker: "WebSocket.onmessage", invokerType: "event-listener", sourceURL: "http://127.0.0.1:7007/js/chat-render.js?v=3", sourceFunctionName: "renderHistory", sourceCharPosition: 4321 },
      ],
    }]);
    const [entry] = h.log() as unknown as Array<{ kind: string; ms: number; blockMs: number; renderMs: number; scripts: Array<Record<string, unknown>> }>;
    expect(entry).toMatchObject({ kind: "frame", ms: 6100, blockMs: 6050, renderMs: 20 });
    expect(entry.scripts[0]).toEqual({
      ms: 5800, layoutMs: 3000, invoker: "WebSocket.onmessage", type: "event-listener",
      src: "/js/chat-render.js", fn: "renderHistory", pos: 4321,
    });
    expect(entry.scripts[1].fn).toBe("small");
  });

  it("ignores frames under half a second", () => {
    const h = loadProbe({ observers: true });
    h.emit("long-animation-frame", [{ duration: 300, startTime: 0, scripts: [] }]);
    expect(h.log()).toHaveLength(0);
  });

  it("records a click that waited, with what it landed on", () => {
    const h = loadProbe({ observers: true });
    h.emit("event", [
      { name: "pointerdown", startTime: 100, processingStart: 5500, duration: 5600, target: { tagName: "TEXTAREA", id: "chat-input", className: "composer big extra" } },
      { name: "pointermove", startTime: 100, processingStart: 5500, duration: 5600, target: null },
      { name: "click", startTime: 0, processingStart: 20, duration: 120, target: null },
    ]);
    expect(h.log()).toEqual([expect.objectContaining({
      kind: "input", event: "pointerdown", delayMs: 5400, ms: 5600, target: "textarea#chat-input.composer.big",
    })]);
  });
});

// "I can click around but the chat box won't take typing": the page is not
// blocked, so only this probe sees it — keys reaching the page with no text
// field focused.
describe("renderer freeze probe: typing that misses every text field", () => {
  const BODY = { tagName: "BODY", className: "" };
  const COMPOSER = { tagName: "TEXTAREA", id: "msg-input", className: "" };

  function typeKeys(h: Harness, keys: string[], gapMs = 150): void {
    for (const key of keys) {
      h.fire("keydown", { key });
      h.advance(gapMs);
    }
  }

  it("records a burst that went to the body, with what was pressed last and never the keys", async () => {
    const h = loadProbe();
    h.fire("pointerdown", { target: COMPOSER });
    h.advance(400);
    h.focus(BODY);
    typeKeys(h, ["s", "e", "c", "r", "e", "t"]);
    await h.runNextTimer(); // the burst ends after two quiet seconds
    const [entry] = h.log() as unknown as Array<Record<string, unknown>>;
    expect(entry).toMatchObject({
      kind: "keymiss", count: 6, ms: 750, focus: "body", pressed: "textarea#msg-input", pressedAgoMs: 400,
    });
    expect(JSON.stringify(h.log())).not.toContain("secret");
    expect(JSON.stringify(h.log())).not.toMatch(/"key"/);
  });

  it("names a focused field that is read-only or disabled", async () => {
    const h = loadProbe();
    h.focus({ ...COMPOSER, readOnly: true });
    typeKeys(h, ["a", "b", "c"]);
    await h.runNextTimer();
    expect(h.log()).toEqual([expect.objectContaining({ kind: "keymiss", focus: "textarea#msg-input[readonly]" })]);
  });

  it("stays silent while typing goes into a text field", async () => {
    const h = loadProbe();
    h.focus(COMPOSER);
    typeKeys(h, ["h", "e", "l", "l", "o"]);
    h.focus({ tagName: "INPUT", type: "search", className: "" });
    typeKeys(h, ["x", "y", "z"]);
    h.focus({ tagName: "DIV", isContentEditable: true, className: "" });
    typeKeys(h, ["q", "r", "s"]);
    expect(h.pendingTimers()).toBe(0);
    expect(h.log()).toHaveLength(0);
  });

  it("ignores shortcuts, named keys and a key or two", async () => {
    const h = loadProbe();
    h.focus(BODY);
    for (const e of [{ key: "k", ctrlKey: true }, { key: "p", metaKey: true }, { key: "Escape" }, { key: "ArrowUp" }, { key: "a", isComposing: true }]) {
      h.fire("keydown", e);
    }
    expect(h.pendingTimers()).toBe(0);
    typeKeys(h, ["j", "k"]);
    await h.runNextTimer();
    expect(h.log()).toHaveLength(0);
  });

  it("splits bursts on a two-second pause", async () => {
    const h = loadProbe();
    h.focus(BODY);
    typeKeys(h, ["a", "b"], 2500);
    // Each key ended its own one-key burst: nothing recorded.
    typeKeys(h, ["c", "d", "e"]);
    await h.runNextTimer();
    expect(h.log()).toEqual([expect.objectContaining({ kind: "keymiss", count: 3 })]);
  });
});
