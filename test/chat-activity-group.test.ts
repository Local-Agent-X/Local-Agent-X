// @vitest-environment happy-dom
//
// What a closed group of tool calls costs the page: its line, and nothing
// behind it. On 2026-12-31 a chat of 89 messages held 1,656 unseen cards and
// 52,000 elements; the page froze for seconds and the live reply rebuilt all of
// its own on every event. The cards are drawn when a group is opened, and what
// they show then is what they always showed.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, unknown>;
const load = <T>(file: string, ret: string): T => {
  const src = readFileSync(join(here, "../public/js/" + file), "utf8");
  // eslint-disable-next-line no-new-func
  return new Function(`${src}; return ${ret};`)() as T;
};

type Ev = Record<string, unknown>;
type Api = {
  _renderAssistantToolArtifacts: (body: HTMLElement, data: Ev) => void;
  setDrawnOpen: (el: Element, open: boolean) => void;
  toggleActivityGroup: (header: Element) => void;
  toggleToolCard: (header: Element) => void;
  preserveOpenState: (oldNode: Element, fresh: Element) => void;
};
const page = g as unknown as Api;

beforeEach(() => {
  document.body.innerHTML = "";
  g.esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  console.error = (...a: unknown[]) => { throw new Error("render error: " + a.map(String).join(" ")); };
  Object.assign(g, load<object>("chat-tool-cards.js", "{ makeToolCard, appendToolChip, updateToolProgress, attachMediaPreview, toolSummary, toolCallFull }"));
  Object.assign(g, load<object>("chat-activity-group.js", "{ activityCallsOf, drawActivityGroups, drawDeferred, setDrawnOpen, toggleActivityGroup, toggleToolCard }"));
  Object.assign(g, load<object>("chat-tool-call-view.js", "{ decorateToolCard }"));
  Object.assign(g, load<object>("chat-declassify-action.js", "{ isKernelBlockNotice, renderKernelBlockNotice, standingBlockEnd }"));
  Object.assign(g, load<object>("chat-file-changes.js", "{ fileChangesOf, renderFileChangesCard, changesNoticeCovers }"));
  Object.assign(g, load<object>("chat-cards.js", "{ cardsOf, renderChatCards }"));
  Object.assign(g, load<object>("chat-progress.js", "{ isProgressTool, renderReplyClose }"));
  Object.assign(g, load<object>("chat-turn-flow.js", "{ isSegmentBreak, toolSegmentsOf, activitySummaryOf, formatElapsed }"));
  Object.assign(g, load<object>("chat-render-artifacts.js", "{ _renderAssistantToolArtifacts, _updateActivityOutcome, toolOutcomeOf }"));
  Object.assign(g, load<object>("chat-render-open-state.js", "{ preserveOpenState }"));
});

const start = (id: string, name = "bash", args: Ev = { command: "echo " + id }): Ev => ({ type: "start", name, toolCallId: id, args });
const end = (id: string, name = "bash", extra: Ev = {}): Ev => ({ type: "end", name, toolCallId: id, status: "ok", result: "out " + id, ...extra });

function draw(data: Ev): { body: HTMLElement; group: HTMLElement } {
  const body = document.createElement("div");
  body.className = "msg-body";
  page._renderAssistantToolArtifacts(body, data);
  document.body.appendChild(body);
  return { body, group: body.querySelector(".activity-group") as HTMLElement };
}
const cards = (el: Element) => [...el.querySelectorAll<HTMLElement>(".tool-card")];
const open = (group: Element) => page.toggleActivityGroup(group.querySelector(".activity-group-header")!);
const openCard = (card: Element) => page.toggleToolCard(card.querySelector(".tool-header")!);

describe("a closed group", () => {
  it("costs the same whether it holds two calls or two hundred, and says how they went", () => {
    const run = (n: number) => Array.from({ length: n }, (_, i) => [start("c" + i, i % 2 ? "read" : "bash"), end("c" + i, i % 2 ? "read" : "bash", { result: "x".repeat(5000) })]).flat();
    const two = draw({ toolEvents: run(2) });
    const many = draw({ toolEvents: [...run(200), start("bad"), end("bad", "bash", { status: "error" })] });
    expect(many.body.querySelectorAll("*").length).toBe(two.body.querySelectorAll("*").length);
    expect(cards(many.body)).toEqual([]);
    expect(many.group.querySelector(".activity-label")!.textContent).toBe("Ran 101 commands, read 100 files · 1 failed");
    expect(many.group.querySelector(".activity-count")!.getAttribute("data-total")).toBe("201");
  });

  it("still shows what a call made or looked at", () => {
    const seen = "shown-" + "a".repeat(32) + ".png";
    const { body, group } = draw({ toolEvents: [
      start("p", "generate_image", {}), end("p", "generate_image", { result: "View: /images/cat.png" }),
      start("v", "view_image", {}), end("v", "view_image", { metadata: { pictures: [seen] } }),
    ] });
    expect(group.classList.contains("open")).toBe(false);
    expect(body.querySelector(".tool-media-preview img")!.getAttribute("src")).toContain("/images/cat.png");
    expect(group.querySelector(".shown-pictures img")!.getAttribute("src")).toContain(seen);
  });
});

describe("opening", () => {
  it("draws the cards once; a card's command and result only when it is opened too", () => {
    const { group } = draw({ toolEvents: [start("a"), end("a", "bash", { status: "error", result: "boom" }), start("b", "read", { path: "x.ts" }), end("b", "read")] });
    open(group);
    expect(group.querySelector(".activity-group-header")!.getAttribute("aria-expanded")).toBe("true");
    const [bash, read] = cards(group);
    expect([bash, read].map((c) => c.querySelector(".indicator")!.className)).toEqual(["indicator blocked", "indicator allowed"]);
    expect(bash.textContent).not.toContain("boom");
    openCard(bash);
    expect(bash.querySelector(".tool-detail")!.textContent).toBe("boom");
    expect(bash.querySelector(".tool-io-shell")!.textContent).toBe("echo a");
    expect(read.querySelector(".tool-io")).toBeNull();
    open(group);
    open(group);
    expect(cards(group)).toEqual([bash, read]);
  });

  it("one tool's calls in a row share a card: the newest named, its result shown, the waiting ones under it", () => {
    const { group } = draw({ toolEvents: [start("a"), end("a"), start("b"), end("b"), start("c"), start("d")] });
    open(group);
    const [card] = cards(group);
    expect(cards(group)).toHaveLength(1);
    expect(card.querySelector(".tool-count")!.textContent).toBe("×4");
    expect(card.querySelector(".tool-summary")!.textContent).toBe("Running: echo d");
    openCard(card);
    expect(card.querySelector(".tool-detail")!.firstChild!.textContent).toBe("out b");
    expect([...card.querySelectorAll(".tool-detail > div")].map((d) => d.textContent)).toEqual(["#3 Running: echo c", "#4 Running: echo d"]);
  });

  it("a chip and a running tool's progress are on its card", () => {
    const { group } = draw({ toolEvents: [start("a", "build_app", {})], chips: [{ kind: "blocked", label: "Blocked by op" }], progressByTool: { build_app: { message: "Calling Write" } } });
    open(group);
    const [card] = cards(group);
    expect(card.querySelector(".tool-chip")!.textContent).toContain("Blocked by op");
    expect(card.querySelector(".tool-progress-text")!.textContent).toBe("Calling Write");
    expect(card.classList.contains("open")).toBe(true);
  });
});

describe("a live rebuild", () => {
  const events = [start("a"), end("a"), start("b", "read", { path: "x.ts" }), end("b", "read")];

  it("keeps an open group and its open card open, with their contents", () => {
    const old = draw({ toolEvents: events });
    open(old.group);
    openCard(cards(old.group)[0]);
    const fresh = draw({ toolEvents: [...events, start("c", "grep", { pattern: "p" })] });
    page.preserveOpenState(old.body, fresh.body);
    const now = cards(fresh.group);
    expect(now.map((c) => c.classList.contains("open"))).toEqual([true, false, false]);
    expect(now[0].querySelector(".tool-detail")!.textContent).toBe("out a");
  });

  it("a card left open in a group the reader closed is open when they come back to it", () => {
    const old = draw({ toolEvents: events });
    open(old.group);
    openCard(cards(old.group)[1]);
    open(old.group);
    const fresh = draw({ toolEvents: events });
    page.preserveOpenState(old.body, fresh.body);
    expect(fresh.group.classList.contains("open")).toBe(false);
    open(fresh.group);
    expect(cards(fresh.group).map((c) => c.classList.contains("open"))).toEqual([false, true]);
  });

  it("draws nothing inside the groups nobody opened", () => {
    const fresh = draw({ toolEvents: events });
    page.preserveOpenState(draw({ toolEvents: events }).body, fresh.body);
    expect(cards(fresh.body)).toEqual([]);
  });
});

describe("how often a live reply is redrawn", () => {
  it("every frame while a redraw is cheap; never more than about a sixth of the time once it is not", () => {
    const { liveSwapGapMs } = load<{ liveSwapGapMs: (ms: number) => number }>("chat-render-live.js", "{ liveSwapGapMs }");
    expect(liveSwapGapMs(3)).toBe(0);
    for (const cost of [5, 40, 150]) expect(cost / (cost + liveSwapGapMs(cost))).toBeLessThanOrEqual(1 / 6 + 1e-9);
    expect(liveSwapGapMs(5000)).toBe(1000); // it still moves
  });
});
