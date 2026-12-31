// @vitest-environment happy-dom
//
// Why a turn stopped, and what to do about it, is the one line its reader must
// see. The owner opened a chat the time limit had stopped and thought the line
// was gone (2026-12-30): it was drawn as a small, italic, muted, see-through
// footnote. It is one element, the same live and in a reopened chat, and it
// reads like the reply it ends.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { deadlineStopNotice } from "../src/canonical-loop/chat-runner/stop-notices.js";
import { INTERRUPTED_TURN_BOUNDARY } from "../src/harness-text.js";
import { projectSessionForUI } from "../src/memory/session-ui-projection.js";
import type { Session } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, unknown>;
const source = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");
const load = <T>(files: string[], ret: string): T =>
  // eslint-disable-next-line no-new-func
  new Function(`${files.map(source).join("\n;\n")}; return ${ret};`)() as T;

const SESSION = "s1";
type Store = { applyEvent(id: string, e: unknown): void; get(id: string): unknown };
let store: Store;
let buildLive: (parent: HTMLElement, store: unknown) => HTMLElement;
let renderMessage: (msg: unknown) => HTMLElement | null;

beforeEach(() => {
  document.body.innerHTML = '<div id="messages"></div>';
  g.esc = (s: unknown) => String(s ?? "");
  g.md = (s: unknown) => String(s ?? "");
  g.mdPreviewMode = true;
  g.isContentIdle = () => false;
  g.thinkingHTML = () => "";
  g.formatMsgTime = () => "";
  g.autoScroll = () => {};
  // The renderers log what they catch: make a missing global a failure.
  console.error = (...a: unknown[]) => { throw new Error("render error: " + a.map(String).join(" ")); };
  Object.assign(g, load<object>(["chat-tool-cards.js"], "{ makeToolCard, appendToolChip, updateToolProgress, attachMediaPreview, toolSummary }"));
  Object.assign(g, load<object>(["chat-activity-group.js"], "{ activityCallsOf, drawActivityGroups, drawDeferred, setDrawnOpen, toggleActivityGroup }"));
  Object.assign(g, load<object>(["chat-progress.js"], "{ isProgressTool, renderReplyClose }"));
  Object.assign(g, load<object>(["chat-turn-flow.js"], "{ isSegmentBreak, toolSegmentsOf, renderTurnNow, activitySummaryOf, turnTokenEstimate, placeTurnNow }"));
  Object.assign(g, load<object>(["chat-still-working.js"], "{ heldByFiguresCheck, placeStillWorking }"));
  Object.assign(g, load<object>(["chat-render-artifacts.js"], "{ _buildLiveAssistantInto, _renderAssistantToolArtifacts, renderTimelineBlocks, _updateActivityOutcome, toolOutcomeOf }"));
  Object.assign(g, load<object>(["chat-helpers.js"], "{ addMessageEl, messageAttachmentsHtml }"));
  renderMessage = load(["chat-render.js"], "renderMessage");
  buildLive = g._buildLiveAssistantInto as typeof buildLive;
  store = load(["chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js"], "window.ChatStreamStore");
});

const messages = () => document.getElementById("messages") as HTMLElement;

describe("the stop notice", () => {
  it("is the same element while the turn is live and when the chat is opened again", () => {
    const { delta, stopped } = deadlineStopNotice({ elapsedMs: 7_200_000 }, "maxWallTimeMs=7200000");

    store.applyEvent(SESSION, { type: "stream", delta: "Half done." });
    store.applyEvent(SESSION, { type: "stream", delta, fromApp: true, stopLine: true });
    store.applyEvent(SESSION, stopped);
    const bubble = buildLive(messages(), store.get(SESSION));
    expect(bubble.querySelector(".msg-body")!.textContent).not.toContain("I stopped here");
    const live = bubble.querySelectorAll(".msg-body > .stop-notice");
    expect(live).toHaveLength(1);
    expect(live[0].textContent).toBe(stopped.reason);

    const { reason, debug, firedBy } = stopped;
    const saved = { id: SESSION, updatedAt: 0, messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "Half done." },
      { role: "assistant", content: INTERRUPTED_TURN_BOUNDARY, _interrupted: true, _stopNote: { reason, debug, firedBy } },
    ] } as unknown as Session;
    const reopened = renderMessage(projectSessionForUI(saved).messages.at(-1))!.querySelectorAll(".msg-body > .stop-notice");
    expect(reopened).toHaveLength(1);
    expect(reopened[0].outerHTML).toBe(live[0].outerHTML);
  });
});

describe("the stop notice's style", () => {
  const cssDir = join(here, "../public/css");
  const rules = readdirSync(cssDir).filter((f) => f.endsWith(".css")).flatMap((file) => {
    const css = readFileSync(join(cssDir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selector: m[1].trim(),
      style: new Map(m[2].split(";").filter((d) => d.includes(":")).map((d) => {
        const at = d.indexOf(":");
        return [d.slice(0, at).trim(), d.slice(at + 1).trim()] as const;
      })),
    }));
  });
  const notice = rules.filter((r) => /\.stop-notice(?![\w-])/.test(r.selector));
  const rem = (size: string) => Number(size.match(/^([\d.]+)rem$/)?.[1] ?? NaN);

  it("no stylesheet makes it a footnote again", () => {
    expect(notice.length).toBeGreaterThan(0);
    const body = rem(rules.find((r) => r.selector === ".msg-body")!.style.get("font-size")!);
    expect(body).toBeGreaterThan(0);
    for (const { selector, style } of notice) {
      expect(style.has("opacity"), `${selector} opacity`).toBe(false);
      expect(style.has("font"), `${selector} font shorthand`).toBe(false);
      expect(style.get("font-style") ?? "normal", selector).toBe("normal");
      expect(style.get("color") ?? "var(--text)", selector).toBe("var(--text)");
      // Unset, it is the reply's own size.
      if (style.has("font-size")) expect(rem(style.get("font-size")!), `${selector} font-size`).toBeGreaterThanOrEqual(body);
    }
  });

  it("has an accent edge and a surface of its own, from the theme's tokens", () => {
    const base = notice.find((r) => r.selector === ".stop-notice")!.style;
    expect(base.get("border-left")).toContain("var(--accent)");
    expect(base.get("background")).toContain("var(--surface)");
  });
});
