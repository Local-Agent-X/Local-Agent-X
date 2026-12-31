// @vitest-environment happy-dom
//
// C7: unit tests for the pure width-clamp helper in
// public/js/chat-agent-feeds-resize.js (`clampAgentFeedsWidth`) that backs the
// right-rail drag-to-resize. The file is a browser global-script whose only
// top-level side effect is a DOM-guarded init (getElementById('agent-feeds') →
// null here → no-op), so — matching chat-agent-feeds-tree.test.ts — we load its
// source in a Function factory and lift out the pure function + its constants.
//
// clampAgentFeedsWidth touches no DOM and no storage: it's a pure numeric clamp
// with a default fallback, which is exactly the resize correctness we can test
// headlessly (the pointer-drag glue itself is DOM/pointer-event only — see the
// note at the bottom of this file).
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

let clampAgentFeedsWidth: (w: unknown, max?: number) => number;
let agentFeedsMaxWidth: () => number;
let agentFeedsDefaultWidth: (tab: string, viewportWidth?: number, max?: number) => number;
let getAgentFeedsWidth: (tab?: string) => number;
let applyAgentFeedsTabWidth: (tab: string) => void;
let springAgentFeedsOpen: (panel: HTMLElement, w: number, from?: number) => void;
let MIN: number, MAX: number, DEFAULT: number, CHAT_MIN: number;

// Spring.animate's contract that matters here: a new animation of the same
// element+property replaces the running one, whose onDone then never fires.
interface FakeAnim { target: number; onDone?: () => void }
const running = new Map<HTMLElement, FakeAnim>();
const fakeSpring = {
  animate(el: HTMLElement, _prop: string, target: number, opts: { onDone?: () => void }) {
    running.set(el, { target, onDone: opts.onDone });
  },
};
function landSpring(el: HTMLElement): void {
  const a = running.get(el);
  running.delete(el);
  el.style.width = `${a?.target}px`;
  a?.onDone?.();
}

beforeAll(() => {
  const src = readFileSync(join(here, "../public/js/chat-agent-feeds-resize.js"), "utf8");
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    "Spring",
    src +
      "\nreturn { clampAgentFeedsWidth, agentFeedsMaxWidth, agentFeedsDefaultWidth," +
      " getAgentFeedsWidth, applyAgentFeedsTabWidth, springAgentFeedsOpen, AGENT_FEEDS_MIN, AGENT_FEEDS_MAX," +
      " AGENT_FEEDS_DEFAULT, CHAT_MIN_VISIBLE };"
  );
  const m = factory(fakeSpring);
  springAgentFeedsOpen = m.springAgentFeedsOpen;
  clampAgentFeedsWidth = m.clampAgentFeedsWidth;
  agentFeedsMaxWidth = m.agentFeedsMaxWidth;
  agentFeedsDefaultWidth = m.agentFeedsDefaultWidth;
  getAgentFeedsWidth = m.getAgentFeedsWidth;
  applyAgentFeedsTabWidth = m.applyAgentFeedsTabWidth;
  MIN = m.AGENT_FEEDS_MIN;
  MAX = m.AGENT_FEEDS_MAX;
  DEFAULT = m.AGENT_FEEDS_DEFAULT;
  CHAT_MIN = m.CHAT_MIN_VISIBLE;
});

function setViewport(w: number): void {
  Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
}

// happy-dom does no layout, so a real rect is always 0 — stub the one read.
function makeSidebar(width: number): HTMLElement {
  const el = document.createElement("div");
  el.id = "sidebar";
  el.getBoundingClientRect = (() => ({ width })) as unknown as HTMLElement["getBoundingClientRect"];
  document.body.appendChild(el);
  return el;
}

afterEach(() => {
  document.getElementById("sidebar")?.remove();
  document.getElementById("agent-feeds")?.remove();
  localStorage.clear();
});

describe("tab-aware right-panel defaults", () => {
  it("opens ordinary tabs at the nav sidebar's width and Browser near two-thirds", () => {
    expect(agentFeedsDefaultWidth("agents", 1920, 1560)).toBe(256);
    expect(agentFeedsDefaultWidth("artifacts", 1920, 1560)).toBe(256);
    expect(agentFeedsDefaultWidth("terminal", 1920, 1560)).toBe(256);
    expect(agentFeedsDefaultWidth("agents", 1280, 920)).toBe(256);
    expect(agentFeedsDefaultWidth("browser", 1920, 1560)).toBe(1190);
    expect(agentFeedsDefaultWidth("changes", 1920, 1560)).toBe(960);
  });

  // With both sidebars at their defaults the chat column is the window's middle,
  // so what is centred in it is centred on a theme's picture too.
  it("an ordinary tab's default is the nav sidebar's default, in every place it is written", () => {
    const css = readFileSync(join(here, "../public/css/app.css"), "utf8");
    const nav = readFileSync(join(here, "../public/js/app-sidebar-toggle.js"), "utf8");
    expect(css).toMatch(new RegExp(`#sidebar\\{width:${DEFAULT}px;min-width:${DEFAULT}px`));
    expect(css).toContain(`.agent-feeds.active{width:${DEFAULT}px;min-width:${DEFAULT}px`);
    expect(nav).toMatch(new RegExp(`DEFAULTW = ${DEFAULT}\\b`));
  });

  it("keeps manual widths separate between Browser and ordinary tabs", () => {
    setViewport(1920);
    localStorage.setItem("lax_agent_feeds_width", "700");
    localStorage.setItem("lax_browser_panel_width", "1100");
    expect(getAgentFeedsWidth("agents")).toBe(700);
    expect(getAgentFeedsWidth("artifacts")).toBe(700);
    expect(getAgentFeedsWidth("browser")).toBe(1100);
  });

  it("resizes an open panel when its tab changes", () => {
    setViewport(1920);
    const panel = document.createElement("div");
    panel.id = "agent-feeds";
    document.body.appendChild(panel);
    applyAgentFeedsTabWidth("browser");
    expect(panel.style.width).toBe("1190px");
    applyAgentFeedsTabWidth("agents");
    expect(panel.style.width).toBe("256px");
  });

  // 2026-12-18: the agent surfaced its browser into a closed panel last left on
  // Agents. The open spring targeted Agents' third, the Browser switch set its
  // two-thirds at once, and the spring's landing put the third back.
  it("a closed panel opened straight onto Browser lands at Browser's width", () => {
    setViewport(1920);
    const panel = document.createElement("div");
    panel.id = "agent-feeds";
    document.body.appendChild(panel);
    springAgentFeedsOpen(panel, getAgentFeedsWidth("agents"), 0);
    applyAgentFeedsTabWidth("browser");
    landSpring(panel);
    expect(panel.style.width).toBe("1190px");
    expect(panel.style.minWidth).toBe("1190px");
    // Once open, a tab switch sets its width at once, with no spring.
    applyAgentFeedsTabWidth("agents");
    expect(running.has(panel)).toBe(false);
    expect(panel.style.width).toBe("256px");
  });
});

describe("clampAgentFeedsWidth (C7 right-rail resize)", () => {
  it("MIN and the default are 256, and 720 is now only the no-viewport fallback", () => {
    expect(MIN).toBe(256);
    // Not a hard cap any more: the live ceiling is agentFeedsMaxWidth(), which
    // is viewport-derived so the BROWSER tab can run near-fullscreen.
    expect(MAX).toBe(720);
    expect(DEFAULT).toBe(256);
  });

  it("passes through an in-range width unchanged", () => {
    expect(clampAgentFeedsWidth(500)).toBe(500);
    expect(clampAgentFeedsWidth(MIN)).toBe(MIN);
    expect(clampAgentFeedsWidth(MAX)).toBe(MAX);
    expect(clampAgentFeedsWidth(DEFAULT)).toBe(DEFAULT);
  });

  it("clamps below MIN up to MIN (never the default, never 0)", () => {
    expect(clampAgentFeedsWidth(261)).toBe(261);
    expect(clampAgentFeedsWidth(100)).toBe(MIN);
    expect(clampAgentFeedsWidth(MIN - 1)).toBe(MIN);
  });

  it("clamps above MAX down to MAX", () => {
    expect(clampAgentFeedsWidth(9999)).toBe(MAX);
    expect(clampAgentFeedsWidth(MAX + 1)).toBe(MAX);
  });

  it("falls back to the default for non-numeric / null / empty (unset storage)", () => {
    expect(clampAgentFeedsWidth(null)).toBe(DEFAULT);
    expect(clampAgentFeedsWidth(undefined)).toBe(DEFAULT);
    expect(clampAgentFeedsWidth("")).toBe(DEFAULT);
    expect(clampAgentFeedsWidth("garbage")).toBe(DEFAULT);
    expect(clampAgentFeedsWidth(NaN)).toBe(DEFAULT);
  });

  it("treats 0 and negatives as the default — width 0 is 'closed', a separate state", () => {
    expect(clampAgentFeedsWidth(0)).toBe(DEFAULT);
    expect(clampAgentFeedsWidth("0")).toBe(DEFAULT);
    expect(clampAgentFeedsWidth(-50)).toBe(DEFAULT);
  });

  it("parses a persisted px string the way localStorage hands it back", () => {
    // localStorage.setItem stores String(w); getItem returns that string.
    expect(clampAgentFeedsWidth("500")).toBe(500);
    expect(clampAgentFeedsWidth("300")).toBe(300);
  });
});

// The panel used to be capped at a fixed 720px, which made a near-fullscreen
// BROWSER tab impossible on any large monitor. The ceiling is now derived from
// the viewport so the user can close the left pane, drag the browser out to
// nearly the whole window, and still have a chat column to talk to the agent in.
describe("agentFeedsMaxWidth (near-fullscreen browser ceiling)", () => {
  it("is the viewport minus the chat minimum when the nav sidebar is closed", () => {
    setViewport(1920);
    expect(agentFeedsMaxWidth()).toBe(1920 - CHAT_MIN);
    // Far past the old hard cap — the whole point of the change.
    expect(agentFeedsMaxWidth()).toBeGreaterThan(MAX);
  });

  it("reserves the nav sidebar while open, and hands that width over when it closes", () => {
    setViewport(1920);
    const sb = makeSidebar(240);
    expect(agentFeedsMaxWidth()).toBe(1920 - CHAT_MIN - 240);
    // Closing the left pane must immediately buy the browser that space.
    sb.classList.add("collapsed");
    expect(agentFeedsMaxWidth()).toBe(1920 - CHAT_MIN);
  });

  it("always leaves the chat column at least CHAT_MIN_VISIBLE", () => {
    setViewport(1600);
    expect(1600 - agentFeedsMaxWidth()).toBeGreaterThanOrEqual(CHAT_MIN);
  });

  it("never returns below MIN, even when the reserve exceeds the viewport", () => {
    // A narrow window: viewport - reserve would go negative and invert the clamp.
    setViewport(400);
    expect(agentFeedsMaxWidth()).toBe(MIN);
    setViewport(200);
    expect(agentFeedsMaxWidth()).toBe(MIN);
  });
});

describe("clampAgentFeedsWidth honours the injected ceiling", () => {
  it("allows widths far beyond the old 720 cap", () => {
    expect(clampAgentFeedsWidth(1560, 1560)).toBe(1560);
    expect(clampAgentFeedsWidth(1200, 1560)).toBe(1200);
    expect(clampAgentFeedsWidth(9999, 1560)).toBe(1560);
  });

  it("the fallback default never passes the ceiling", () => {
    expect(clampAgentFeedsWidth(null, 300)).toBe(DEFAULT);
    expect(clampAgentFeedsWidth("garbage", 300)).toBe(DEFAULT);
  });

  it("a ceiling below MIN cannot invert the clamp", () => {
    expect(clampAgentFeedsWidth(500, 100)).toBe(MIN);
  });

  it("still uses the static fallback when no ceiling is passed", () => {
    expect(clampAgentFeedsWidth(9999)).toBe(MAX);
  });
});

// NOT unit-tested here (irreducibly DOM/pointer glue): the pointerdown/move/up
// drag on .agent-feeds-resize-handle, setPointerCapture, the localStorage
// write on pointerup, dblclick-reset, and toggleAgentFeeds' Spring open/close.
// Those require a real pointer-event stream + layout; they're covered by
// node --check + the reconciliation reasoning in the chunk report.
