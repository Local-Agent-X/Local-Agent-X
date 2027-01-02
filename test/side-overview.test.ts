// @vitest-environment happy-dom
//
// The side panel's Overview (side-overview.js): what the chat on screen is
// doing, its project's plan and spec to read, its context and background
// work. A build wrote its spec and plan and the owner had no way to read them
// but to ask (2026-11-25). Pure producers, loaded via a Function factory like
// the chat-agent-feeds-*.test.ts files.
import { afterEach, describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

type Rec = Record<string, unknown>;
type Work = { now: { id?: string; title: string; on: string; elapsed: string; tokens: number } | null; background: { id: string; title: string }[] };
let api: {
  overviewWork: (feeds: Record<string, Rec>, now: number) => Work;
  overviewSortDocs: (docs: { path: string }[]) => { path: string }[];
  overviewHtml: (view: { work?: Work; docs?: { path: string }[]; context?: Rec | null; processes?: { id: string; command: string }[]; changes?: Rec; asked?: number }) => string;
  overviewDocHtml: (doc: { path: string; text: string | null }) => string;
  overviewDocToOpen: (ev: Rec | null) => string;
  overviewContextHtml: (status: Rec | null, opened: Record<string, boolean>) => string;
  overviewProcessHtml: (p: Rec | null, now: number) => string;
  overviewFileHtml: (f: Rec | null, req: Rec) => string;
  overviewContentsHtml: (items: Rec[]) => string;
  overviewPlanSection: (plan: Rec | null, now: number, open: boolean) => string;
};

beforeAll(() => {
  const src =
    readFileSync(join(here, "../public/js/shared-escape.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/chat-agent-feeds-render.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/chat-agent-feeds-ambient.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/chat-agent-feeds-jobs.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/side-overview-detail.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/side-overview-plan.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/side-overview.js"), "utf8");
  // eslint-disable-next-line no-new-func
  api = new Function("md", src + "\nreturn { overviewWork, overviewSortDocs, overviewHtml, overviewDocHtml, overviewDocToOpen, overviewContextHtml, overviewProcessHtml, overviewFileHtml, overviewContentsHtml, overviewPlanSection };")((t: string) => `<p>${t}</p>`);
});

const NOW = 1_700_000_000_000;
const toEl = (html: string) => { const h = document.createElement("div"); h.innerHTML = html; return h; };

describe("overviewWork", () => {
  it("is the live root job, the worker it is on and their tokens; every live record is background", () => {
    const feeds: Record<string, Rec> = {
      orch: { id: "orch", name: "Worker: Build label-check-sol (chunks 1-5)", status: "working", startedAt: NOW - 120_000, totalTokens: 1000 },
      w1: { id: "w1", name: "Chunk 4/5: Native scan", status: "completed", parentOpId: "orch", startedAt: NOW - 100_000, totalTokens: 500 },
      w2: { id: "w2", name: "Finish fix 1: hostile findings (1 of 4)", status: "working", parentOpId: "orch", startedAt: NOW - 30_000, totalTokens: 2000 },
    };
    const w = api.overviewWork(feeds, NOW);
    expect(w.now).toMatchObject({ id: "orch", title: "Build label-check-sol (chunks 1-5)", on: "Finish fix 1: hostile findings (1 of 4)", tokens: 3500 });
    expect(w.background.map((b) => b.id)).toEqual(["orch", "w2"]);
  });

  it("is nothing when nothing runs", () => {
    expect(api.overviewWork({ done: { id: "done", status: "completed" } }, NOW)).toEqual({ now: null, background: [] });
  });
});

describe("overviewHtml", () => {
  it("lists the plan first, then the spec, and says when there is none", () => {
    const sorted = api.overviewSortDocs([{ path: "README.md" }, { path: "spec/ledger.md" }, { path: "spec/plan.md" }, { path: "twins/ai.md" }, { path: "spec/product.md" }]);
    expect(sorted.map((d) => d.path)).toEqual(["spec/plan.md", "spec/product.md", "spec/ledger.md", "README.md", "twins/ai.md"]);
    const el = toEl(api.overviewHtml({ docs: sorted }));
    expect([...el.querySelectorAll("[data-overview-doc]")].map((b) => b.getAttribute("data-overview-doc"))[0]).toBe("spec/plan.md");
    expect(toEl(api.overviewHtml({ docs: [] })).textContent).toContain("No plan or spec in this chat's project yet");
  });

  it("shows what is running, the context used, and nothing made up when unmeasured", () => {
    const work = { now: { id: "orch", title: "Build label-check-sol", on: "Finish fix 1: hostile findings (1 of 4)", elapsed: "31m", tokens: 0 }, background: [{ id: "orch", title: "Build label-check-sol" }] };
    const el = toEl(api.overviewHtml({ work, context: { percentage: 8, usedTokens: 73_000, maxTokens: 921_000 } }));
    expect(el.querySelector(".overview-now-title")!.textContent).toBe("Build label-check-sol");
    expect(el.textContent).toContain("8% used");
    expect([...el.querySelectorAll("[data-overview-job]")].map((e) => e.getAttribute("data-overview-job"))).toEqual(["orch", "orch"]);
    expect(el.querySelector("[data-overview-context]")!.textContent).toContain("8% used");
    expect(toEl(api.overviewHtml({})).textContent).toContain("Not measured yet");
    expect(toEl(api.overviewHtml({})).textContent).toContain("Nothing running in this chat");
  });

  it("opens the document a reply closes on, and nothing for any other event", () => {
    const end = (metadata: Rec, toolName = "wrap_up") => ({ type: "tool_end", toolName, metadata });
    expect(api.overviewDocToOpen(end({ wrapUp: { recap: "The plan is ready.", open: "spec/plan.md" } }))).toBe("spec/plan.md");
    expect(api.overviewDocToOpen(end({ wrapUp: { recap: "Done." } }))).toBe("");
    expect(api.overviewDocToOpen(end({ wrapUp: { recap: "x", open: "spec/plan.md" } }, "edit"))).toBe("");
    expect(api.overviewDocToOpen({ type: "done" })).toBe("");
    expect(api.overviewDocToOpen(null)).toBe("");
  });

  it("renders a document as markdown with a way back, and escapes its path", () => {
    const el = toEl(api.overviewDocHtml({ path: "spec/<b>plan</b>.md", text: "## Chunk 1" }));
    expect(el.querySelector("[data-overview-back]")).not.toBeNull();
    expect(el.querySelector(".overview-doc-body")!.innerHTML).toBe("<p>## Chunk 1</p>");
    expect(el.querySelector(".overview-doc-path")!.innerHTML).not.toContain("<b>");
    expect(toEl(api.overviewDocHtml({ path: "spec/plan.md", text: null })).textContent).toContain("Could not read this document");
  });
});

// 2026-11-30: the chat said its Gradle build ran in the background (a
// process_start) while Background said "No background work".
describe("Background lists the programs the chat started", () => {
  it("shows a running program by its command, beside the builds", () => {
    const work: Work = { now: null, background: [{ id: "orch", title: "Build shop-helper" }] };
    const el = toEl(api.overviewHtml({ work, processes: [{ id: "px-c9995e17", command: "cd android && ./gradlew assembleDebug" }] }));
    const rows = [...el.querySelectorAll(".overview-bg-title")].map((r) => r.textContent);
    expect(rows).toEqual(["Build shop-helper", "cd android && ./gradlew assembleDebug"]);
    expect(el.querySelector('[data-overview-process="px-c9995e17"]')).not.toBeNull();
    expect(el.textContent).not.toContain("No background work");
  });

  // The cut ended in U+FFFD: the file was saved in a Windows code page (2026-12-11).
  it("cuts a long command to fit, with an ellipsis", () => {
    const el = toEl(api.overviewHtml({ processes: [{ id: "p", command: "x".repeat(200) }] }));
    const title = el.querySelector(".overview-bg-title")!.textContent!;
    expect(title.length).toBe(70);
    expect(title.endsWith("\u2026")).toBe(true);
  });
});

// 2026-12-11: "20% used" said nothing of what filled it, and a Background row
// showed a cut-off command that opened nothing. 2026-12-29: the same parts,
// numbers and words as the phone's context sheet, from the same endpoint.
describe("Context detail", () => {
  const status = {
    known: true, percentage: 20, usedTokens: 100_000, maxTokens: 500_000,
    breakdown: [
      { id: "tool_results", label: "Tool results", tokens: 60_000 }, { id: "messages", label: "Messages", tokens: 24_000 },
      { id: "tools", label: "Built-in tools", tokens: 15_800 }, { id: "something_new", label: "Something <new>", tokens: 200 },
    ],
    detail: {
      messages: [{ id: "replies", label: "Replies", tokens: 20_000, count: 4 }, { id: "user", label: "Your messages", tokens: 4_000, count: 5 }],
      tool_results: Array.from({ length: 10 }, (_, i) => ({ id: `tool_${i}`, label: `tool_${i}`, tokens: 6_000, count: 2 })),
    },
  };
  const text = (e: Element) => e.textContent!.replace(/\s+/g, " ").trim();

  it("is the total, the parts of the window to one decimal, and the free space last", () => {
    const el = toEl(api.overviewContextHtml(status, {}));
    expect(text(el.querySelector(".overview-ctx-total")!)).toBe("20% used, 100.0k of 500.0k tokens");
    expect([...el.querySelectorAll(".overview-ctx-parts > li")].map(text)).toEqual([
      "Tool results60.0k tokens12.0%", "Messages24.0k tokens4.8%", "Built-in tools15.8k tokens3.2%", "Something <new>200 tokens0.0%", "Free space400.0k tokens80.0%",
    ]);
    expect(el.textContent).toContain("Parts are estimated.");
  });

  it("draws the bar in the same parts, and says it in words to a screen reader", () => {
    const bar = toEl(api.overviewContextHtml(status, {})).querySelector(".overview-ctx-bar")!;
    expect([...bar.querySelectorAll("i")].map((i) => [i.getAttribute("data-ctx-part"), (i as HTMLElement).style.width])).toEqual([
      ["tool_results", "12.00%"], ["messages", "4.80%"], ["tools", "3.16%"], ["something_new", "0.04%"],
    ]);
    expect(bar.getAttribute("role")).toBe("img");
    expect(bar.getAttribute("aria-label")).toBe("20% used, 100.0k of 500.0k tokens");
  });

  it("opens a part's finer split under it, the tools that take the most and the rest as one line", () => {
    const closed = toEl(api.overviewContextHtml(status, {}));
    expect([...closed.querySelectorAll("[data-overview-part]")].map((b) => [b.tagName, b.getAttribute("data-overview-part"), b.getAttribute("aria-expanded")]))
      .toEqual([["BUTTON", "tool_results", "false"], ["BUTTON", "messages", "false"]]);
    expect(closed.querySelector(".overview-ctx-finer")).toBeNull();
    const el = toEl(api.overviewContextHtml(status, { tool_results: true }));
    expect(el.querySelector('[data-overview-part="tool_results"]')!.getAttribute("aria-expanded")).toBe("true");
    const finer = [...el.querySelectorAll(".overview-ctx-finer li")].map(text);
    expect(finer).toHaveLength(9);
    expect(finer[0]).toBe("tool_0×26.0k tokens1.2%");
    expect(finer[8]).toBe("2 more×412.0k tokens2.4%");
  });

  it("is the total alone without the parts, and says so when nothing is known", () => {
    const el = toEl(api.overviewContextHtml({ known: true, percentage: 5, usedTokens: 25_000, maxTokens: 500_000 }, {}));
    expect(text(el)).toBe("5% used, 25.0k of 500.0k tokens");
    expect(el.querySelectorAll(".overview-ctx-bar i")).toHaveLength(1);
    expect(toEl(api.overviewContextHtml(null, {})).textContent).toContain("Reading this chat");
    expect(toEl(api.overviewContextHtml({ known: false }, {})).textContent).toContain("Not measured yet");
    expect(toEl(api.overviewContextHtml({ known: false, failed: true }, {})).textContent).toContain("Could not read");
  });

  it("has a color of its own for every part the server names, in both themes", () => {
    const css = readFileSync(join(here, "../public/css/app.css"), "utf8");
    const owner = readFileSync(join(here, "../src/context-manager/context-breakdown.ts"), "utf8");
    const ids = [...owner.slice(owner.indexOf("const PART_LABELS"), owner.indexOf("export type ContextPartId")).matchAll(/^ {2}(\w+): "/gm)].map((m) => m[1]);
    expect(ids).toHaveLength(8);
    for (const theme of ["\n", '[data-theme="light"] ']) {
      const colors = ids.map((id) => css.split(`${theme}.ctx-part[data-ctx-part=${id}]{--part:`)[1]?.slice(0, 7));
      expect(new Set(colors).size).toBe(8);
      expect(colors.every((c) => /^#[0-9a-f]{6}$/.test(c ?? ""))).toBe(true);
    }
  });
});

// The page as it runs: the row, the meter and the keyboard.
describe("the Context row", () => {
  const win = window as unknown as Record<string, unknown> & { laxOverview: { showContext: () => void; onChatChanged: () => void; refresh: () => void; onTabShown: () => void; onTabHidden: () => void } };
  const known = { known: true, percentage: 20, usedTokens: 100_000, maxTokens: 500_000, breakdown: [{ id: "messages", label: "Messages", tokens: 100_000 }], detail: { messages: [{ id: "user", label: "Your messages", tokens: 100_000, count: 1 }], tool_results: [] } };
  const asked: string[] = [];
  /** The endpoint's next answers, one a question; the known one when none is set. */
  const answers: Array<Promise<{ status: number; body: unknown }>> = [];
  const contextAsks = () => asked.filter((p) => p.includes("/context"));
  const shown = () => document.querySelector(".overview-drop")!.textContent;
  const row = () => document.querySelector<HTMLElement>("[data-overview-context]")!;
  const isOpen = () => document.querySelector(".overview-ctx-total") !== null;
  const press = (el: Element, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const settle = () => new Promise((r) => setTimeout(r, 0));

  beforeAll(() => {
    document.body.innerHTML = '<div id="context-bar"><button id="meter"></button></div><textarea id="msg-input"></textarea><p id="chat"></p><div id="overview-content"></div>';
    win.activeChat = { id: "chat-1" };
    win.lastContextStatus = known;
    win.apiFetch = async (path: string) => {
      asked.push(path);
      const { status, body } = path.includes("/context") ? await (answers.shift() ?? { status: 200, body: known }) : { status: 200, body: { docs: [], processes: [] } };
      return { status, ok: status < 400, json: async () => body };
    };
    win.apiJson = async (path: string) => (await (win.apiFetch as (p: string) => Promise<{ json: () => Promise<unknown> }>)(path)).json();
  });
  beforeEach(() => { win.laxOverview.onChatChanged(); win.laxOverview.onTabShown(); win.laxOverview.onTabHidden(); asked.length = 0; answers.length = 0; });

  it("opens by a click, Enter and Space, asks the phone's endpoint, and keeps the keyboard on it", async () => {
    for (const open of [() => row().click(), () => press(row(), "Enter"), () => press(row(), " ")]) {
      row().focus();
      expect(row().getAttribute("aria-expanded")).toBe("false");
      open();
      await settle();
      expect(isOpen()).toBe(true);
      expect(asked.filter((p) => p.includes("/context"))).toEqual(["/api/sessions/chat-1/context?detail=1"]);
      expect(row().getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(row());
      row().click();
      expect(isOpen()).toBe(false);
      asked.length = 0;
    }
  });

  it("closes on Escape outside a field, a click elsewhere and another chat, and stays for its own parts", async () => {
    const open = async () => { win.laxOverview.showContext(); await settle(); expect(isOpen()).toBe(true); };
    await open();
    document.querySelector<HTMLElement>('[data-overview-part="messages"]')!.click();
    expect(document.querySelector(".overview-ctx-finer")!.textContent).toContain("Your messages");
    document.getElementById("meter")!.click();
    press(document.getElementById("msg-input")!, "Escape");
    expect(isOpen()).toBe(true);
    press(document.getElementById("meter")!, "Escape");
    expect(isOpen()).toBe(false);
    await open();
    document.getElementById("chat")!.click();
    expect(isOpen()).toBe(false);
    await open();
    win.laxOverview.onChatChanged();
    win.laxOverview.onTabShown();
    win.laxOverview.onTabHidden();
    expect(isOpen()).toBe(false);
  });

  it("reads the numbers again once the meter moved, and not before", async () => {
    win.laxOverview.onTabShown();
    win.laxOverview.showContext();
    await settle();
    asked.length = 0;
    win.laxOverview.refresh();
    expect(asked.filter((p) => p.includes("/context"))).toHaveLength(0);
    win.lastContextStatus = { ...known, usedTokens: 120_000 };
    win.laxOverview.refresh();
    expect(asked.filter((p) => p.includes("/context"))).toHaveLength(1);
    await settle();
    win.laxOverview.onTabHidden();
  });

  it("keeps the newer answer when an older one arrives after it", async () => {
    const late: Array<(tokens: number) => void> = [];
    const answer = () => new Promise<{ status: number; body: unknown }>((r) => late.push((usedTokens) => r({ status: 200, body: { ...known, usedTokens } })));
    answers.push(answer(), answer());
    win.laxOverview.onTabShown();
    win.laxOverview.showContext();
    win.lastContextStatus = { ...known, usedTokens: 140_000 };
    win.laxOverview.refresh();
    expect(contextAsks()).toHaveLength(2);
    late[1](140_000);
    await settle();
    late[0](100_000);
    await settle();
    expect(shown()).toContain("140.0k of");
    win.laxOverview.onTabHidden();
  });

  it("asks again when the meter moved while it was answered", async () => {
    let late = (_: { status: number; body: unknown }) => {};
    answers.push(new Promise((r) => { late = r; }));
    win.laxOverview.showContext();
    win.lastContextStatus = { ...known, usedTokens: 160_000 };
    answers.push(Promise.resolve({ status: 200, body: { ...known, usedTokens: 160_000 } }));
    late({ status: 200, body: known });
    await settle();
    expect(contextAsks()).toHaveLength(2);
    expect(shown()).toContain("160.0k of");
  });

  it("says a chat not saved yet is not measured, and only a fault is one", async () => {
    answers.push(Promise.resolve({ status: 404, body: { error: "Session not found: chat-1" } }));
    win.laxOverview.showContext();
    await settle();
    expect(shown()).toContain("Not measured yet");
    for (const fault of [async () => ({ status: 500, body: { error: "x" } }), async () => { throw new Error("offline"); }]) {
      answers.push(fault());
      win.laxOverview.showContext();
      await settle();
      expect(shown()).toContain("Could not read");
    }
  });

  it("shows the good answer when the newest question failed, whichever came first, and tries again on reopening", async () => {
    for (const order of [[1, 0], [0, 1]]) {
      const late: Array<(a: { status: number; body: unknown }) => void> = [];
      const answer = () => new Promise<{ status: number; body: unknown }>((r) => late.push(r));
      win.lastContextStatus = known;
      answers.push(answer(), answer());
      win.laxOverview.onTabShown();
      win.laxOverview.showContext();
      win.lastContextStatus = { ...known, usedTokens: 170_000 };
      win.laxOverview.refresh();
      asked.length = 0;
      answers.push(Promise.resolve({ status: 500, body: {} }), Promise.resolve({ status: 200, body: { ...known, usedTokens: 170_000 } }));
      for (const i of order) { late[i](i === 1 ? { status: 500, body: {} } : { status: 200, body: known }); await settle(); }
      expect(shown()).toContain("100.0k of");
      while (contextAsks().length < 2) { win.laxOverview.onTabShown(); await settle(); }
      expect(shown()).toContain("170.0k of");
      win.laxOverview.onTabHidden();
      asked.length = 0;
    }
  });

  it("tries a failed read again when the Overview is opened again", async () => {
    answers.push(Promise.resolve({ status: 500, body: {} }));
    win.laxOverview.showContext();
    await settle();
    expect(shown()).toContain("Could not read");
    win.laxOverview.onTabShown();
    await settle();
    win.laxOverview.onTabHidden();
    expect(isOpen()).toBe(true);
    expect(contextAsks()).toHaveLength(2);
    win.laxOverview.onTabShown();
    await settle();
    win.laxOverview.onTabHidden();
    expect(contextAsks()).toHaveLength(2);
  });
});

// 2027-01-01: "I want users to be able to see their usage remaining ... in the
// right sidebar by context."
describe("Plan usage", () => {
  const at = new Date(2027, 0, 5, 15, 0).getTime();
  const plan = {
    provider: "anthropic", label: "Anthropic Claude", state: "reported", at,
    windows: [{ id: "5h", label: "5-hour limit", remainingPercent: 62, resetsAt: at + 42 * 60_000 }, { id: "7d", label: "Weekly limit (Opus)", remainingPercent: 8, resetsAt: at + 3 * 86_400_000 }],
  };
  const text = (e: Element | null) => e!.textContent!.replace(/\s+/g, " ").trim();
  const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  it("is one line: what is left of each limit, with how old it is once it is", () => {
    const el = toEl(api.overviewPlanSection(plan, at + 60_000, false));
    expect([...el.querySelectorAll(".overview-plan-window")].map(text)).toEqual(["5-hour 62% left", "Weekly (Opus) 8% left"]);
    expect(el.querySelector(".low")!.textContent).toBe("8% left");
    expect(el.textContent).not.toContain("As of");
    expect(el.querySelector("[data-overview-plan]")!.getAttribute("aria-expanded")).toBe("false");
    expect(text(toEl(api.overviewPlanSection(plan, at + 11 * 60_000, false)))).toContain("As of " + time(at).replace(/\s+/g, " "));
  });

  it("opens on a bar and a reset time for each", () => {
    const el = toEl(api.overviewPlanSection(plan, at + 60_000, true));
    expect([...el.querySelectorAll(".overview-bar")].map((b) => [b.getAttribute("aria-label"), (b.firstElementChild as HTMLElement).style.width]))
      .toEqual([["5-hour limit, 62% left", "62%"], ["Weekly limit (Opus), 8% left", "8%"]]);
    const limits = [...el.querySelectorAll(".overview-plan-limit")].map((e) => e.textContent);
    expect(limits[0]).toContain("Resets " + time(at + 42 * 60_000));
    expect(limits[1]).toContain("Resets " + new Date(at + 3 * 86_400_000).toLocaleDateString([], { weekday: "short" }) + " " + time(at));
    expect(el.textContent).toContain("As of " + time(at));
  });

  it("warns above the limits, in the server's words, for as long as they hold", () => {
    const warning = { text: "At this pace you'll run out <tonight>.", suggestion: "Grok has 99% left this week.", until: at + 60_000 };
    for (const open of [false, true]) {
      const el = toEl(api.overviewPlanSection({ ...plan, warning }, at, open));
      const box = el.querySelector(".overview-plan-warning")!;
      expect([box.firstChild!.textContent, text(box.querySelector(".overview-muted"))]).toEqual([warning.text, warning.suggestion]);
      expect(box.compareDocumentPosition(el.querySelector("[data-overview-plan]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(toEl(api.overviewPlanSection({ ...plan, warning }, at + 60_000, open)).querySelector(".overview-plan-warning")).toBeNull();
    }
    expect(toEl(api.overviewPlanSection({ ...plan, warning: { text: "x", until: at + 1 } }, at, false)).querySelector(".overview-plan-warning .overview-muted")).toBeNull();
  });

  it("drops a limit that has reset, and says why there are no numbers", () => {
    const after = toEl(api.overviewPlanSection(plan, at + 3_600_000, false));
    expect([...after.querySelectorAll(".overview-plan-window")].map(text)).toEqual(["Weekly (Opus) 8% left"]);
    const all = toEl(api.overviewPlanSection(plan, at + 4 * 86_400_000, false));
    expect(text(all)).toContain("Shows after the next reply.");
    expect(all.querySelector("[data-overview-plan]")).toBeNull();
    const none = toEl(api.overviewPlanSection({ provider: "x", label: "<b>X</b>", state: "none", windows: [], note: "Billed <i>per use</i>." }, at, false));
    expect(text(none)).toBe("Plan usage<b>X</b> Billed <i>per use</i>.");
    expect(api.overviewPlanSection(null, at, false)).toBe("");
  });
});

describe("the Plan usage line on the page", () => {
  type Overview = { onChatChanged: () => void; onModelChanged: () => void; refresh: () => void; onTabShown: () => void; onTabHidden: () => void; showContext: () => void };
  const win = window as unknown as Record<string, unknown> & { laxOverview: Overview };
  const asked: string[] = [];
  let answer: () => Promise<{ status: number; body: unknown }>;
  const reported = (left: number, more: Rec = {}) => ({ provider: "xai", label: "xAI Grok", state: "reported", at: Date.now(), windows: [{ id: "7d", label: "Weekly limit", remainingPercent: left }], ...more });
  const line = () => document.querySelector(".overview-plan-line")?.textContent ?? "";
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const plans = () => asked.filter((p) => p.includes("/context"));

  beforeEach(async () => {
    document.body.innerHTML = '<div id="overview-content"></div>';
    win.activeChat = { id: "chat-1" };
    win.lastContextStatus = null;
    answer = async () => ({ status: 200, body: { known: false, planUsage: reported(70) } });
    win.apiFetch = async (path: string, opts?: { headers?: Record<string, string> }) => {
      asked.push(path);
      if (path.includes("/context")) expect(opts?.headers?.["X-Time-Zone"]).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
      const { status, body } = path.includes("/context") ? await answer() : { status: 200, body: { docs: [], processes: [] } };
      return { status, ok: status < 400, json: async () => body };
    };
    win.apiJson = async (path: string) => (await (win.apiFetch as (p: string) => Promise<{ json: () => Promise<unknown> }>)(path)).json();
    win.laxOverview.onTabHidden();
    win.laxOverview.onChatChanged();
    asked.length = 0;
    win.laxOverview.onTabShown();
    await settle();
  });
  afterEach(() => win.laxOverview.onTabHidden());

  it("is read as the Overview opens, and again when the meter moves, the chat or its model changes", async () => {
    expect([plans(), line()]).toEqual([["/api/sessions/chat-1/context"], "Weekly 70% left"]);
    win.laxOverview.refresh();
    await settle();
    expect(plans()).toHaveLength(1);
    answer = async () => ({ status: 200, body: { known: false, planUsage: reported(60) } });
    win.lastContextStatus = { percentage: 1, usedTokens: 1, maxTokens: 100 };
    win.laxOverview.refresh();
    await settle();
    expect([plans().length, line()]).toEqual([2, "Weekly 60% left"]);
    answer = async () => { throw new Error("offline"); };
    win.laxOverview.onModelChanged();
    await settle();
    expect([plans().length, line()]).toEqual([3, ""]);
    answer = async () => ({ status: 404, body: { error: "Session not found", planUsage: reported(50) } });
    win.activeChat = { id: "chat-2" };
    win.laxOverview.onChatChanged();
    await settle();
    expect([plans()[3], line()]).toEqual(["/api/sessions/chat-2/context", "Weekly 50% left"]);
  });

  it("opens by a click and the keyboard, says so to the server, and reads again while newer numbers come", async () => {
    answer = async () => ({ status: 200, body: { known: false, planUsage: reported(70, { refreshing: true }) } });
    const row = () => document.querySelector<HTMLElement>("[data-overview-plan]")!;
    row().focus();
    row().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(plans().at(-1)).toBe("/api/sessions/chat-1/context?plan=1");
    expect([row().getAttribute("aria-expanded"), document.activeElement === row()]).toEqual(["true", true]);
    const count = plans().length;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 4_000);
    try { win.laxOverview.refresh(); await settle(); } finally { vi.restoreAllMocks(); }
    expect(plans().slice(count)).toEqual(["/api/sessions/chat-1/context"]);
    row().click();
    expect(row().getAttribute("aria-expanded")).toBe("false");
  });

  it("takes the open Context detail's answer", async () => {
    answer = async () => ({ status: 200, body: { known: false, planUsage: reported(40) } });
    asked.length = 0;
    win.laxOverview.showContext();
    await settle();
    expect([plans(), line()]).toEqual([["/api/sessions/chat-1/context?detail=1"], "Weekly 40% left"]);
  });

  it("drops the answer to an older question", async () => {
    const late: ((a: { status: number; body: unknown }) => void)[] = [];
    answer = () => new Promise((r) => { late.push(r); });
    win.lastContextStatus = { percentage: 2, usedTokens: 2, maxTokens: 100 };
    win.laxOverview.refresh();
    expect(late.length).toBeGreaterThan(0);
    answer = async () => ({ status: 200, body: { known: false, planUsage: reported(30) } });
    win.lastContextStatus = { percentage: 3, usedTokens: 3, maxTokens: 100 };
    win.laxOverview.refresh();
    await settle();
    expect(line()).toBe("Weekly 30% left");
    late.forEach((older) => older({ status: 200, body: { known: false, planUsage: reported(40) } }));
    await settle();
    expect(line()).toBe("Weekly 30% left");
  });

  it("shows nothing of it from a server that does not say", async () => {
    answer = async () => ({ status: 200, body: { known: false } });
    win.laxOverview.onModelChanged();
    await settle();
    expect(document.getElementById("overview-content")!.textContent).not.toContain("Plan usage");
  });
});

describe("Background program detail", () => {
  const p = { id: "px-1", command: "npm rebuild better-sqlite3 > rebuild.log 2>&1 && npx vitest run --maxWorkers=2 <x>", cwd: "C:/work", pid: 4242, startedAt: NOW - 90_000, exitedAt: null, exitCode: null, output: "ok 1\nok 2", errors: "", truncated: false };

  it("shows the whole command, escaped, where it runs, its output and Stop", () => {
    const el = toEl(api.overviewProcessHtml(p, NOW));
    expect(el.querySelector(".overview-command")!.textContent).toBe(p.command);
    expect(el.querySelector(".overview-command")!.innerHTML).not.toContain("<x>");
    expect(el.textContent).toContain("C:/work");
    expect(el.textContent).toContain("1m");
    expect(el.textContent).toContain("ok 2");
    expect(el.querySelector('[data-overview-stop="px-1"]')).not.toBeNull();
  });

  it("has no Stop once it ended, and says so when it is gone", () => {
    const done = toEl(api.overviewProcessHtml({ ...p, exitedAt: NOW, exitCode: 1 }, NOW));
    expect(done.querySelector("[data-overview-stop]")).toBeNull();
    expect(done.textContent).toContain("Exit code");
    expect(toEl(api.overviewProcessHtml({ id: "px-1", missing: true }, NOW)).textContent).toContain("no longer kept");
    expect(toEl(api.overviewProcessHtml(null, NOW)).textContent).toContain("Reading this program");
  });
});

describe("Contents, changes and files", () => {
  it("lists the chat's messages and the files it changed, each one click from the detail", () => {
    const el = toEl(api.overviewHtml({ asked: 3, changes: { files: 2, added: 10, removed: 4 } }));
    expect(el.querySelector("[data-overview-contents]")!.textContent).toBe("3 messages from you");
    expect(el.querySelector("[data-overview-changes]")!.textContent).toContain("2 files");
    expect(el.querySelector("[data-overview-changes]")!.textContent).toContain("+10");
    expect(toEl(api.overviewHtml({})).textContent).toContain("No files changed yet");
  });

  it("jumps to each message, its text on one line and escaped", () => {
    const el = toEl(api.overviewContentsHtml([{ index: 0, text: "fix the\n<b>build</b>", time: "9:41" }, { index: 1, text: "", time: "" }]));
    const rows = [...el.querySelectorAll("[data-overview-jump]")];
    expect(rows.map((r) => r.getAttribute("data-overview-jump"))).toEqual(["0", "1"]);
    expect(rows[0].querySelector(".overview-toc-text")!.textContent).toBe("fix the <b>build</b>");
    expect(rows[0].innerHTML).not.toContain("<b>");
    expect(rows[1].textContent).toContain("(attachment)");
  });

  it("shows a file numbered with the lines read or changed marked, or why it cannot", () => {
    const text = Array.from({ length: 30 }, (_, i) => "line " + (i + 1)).join("\n");
    const el = toEl(api.overviewFileHtml({ path: "/r/a.ts", text }, { path: "/r/a.ts", line: 10, endLine: 12 }));
    expect([...el.querySelectorAll(".ovf-line.marked")].map((r) => r.getAttribute("data-ovf-line"))).toEqual(["10", "11", "12"]);
    expect(el.querySelector('[data-ovf-line="1"] .ovf-code')!.textContent).toBe("line 1");
    expect(toEl(api.overviewFileHtml({ error: "That file is not one this chat can show" }, { path: ".env" })).textContent).toContain("not one this chat can show");
    expect(toEl(api.overviewFileHtml(null, { path: "a" })).textContent).toContain("Reading this file");
  });
});

// 2026-12-11: Context, a background program and Contents opened on a screen of
// their own; the owner wanted them to drop down under the row clicked.
describe("dropdowns", () => {
  const status = { usedTokens: 1000, maxTokens: 10_000, percentage: 10 };
  it("draw a detail under its own row, the rest of the Overview still there", () => {
    const el = toEl(api.overviewHtml({ context: status, asked: 2, processes: [{ id: "p1", command: "npm test" }, { id: "p2", command: "npm run dev" }],
      open: { context: "<i>ctx-detail</i>", processId: "p2", process: "<i>proc-detail</i>" } }));
    const ctxRow = el.querySelector("[data-overview-context]")!.closest(".overview-drop-row")!;
    expect(ctxRow.classList.contains("open")).toBe(true);
    expect(ctxRow.nextElementSibling!.className).toBe("overview-drop");
    expect(ctxRow.nextElementSibling!.textContent).toBe("ctx-detail");
    const p2 = el.querySelector('[data-overview-process="p2"]')!.closest(".overview-drop-row")!;
    expect(p2.nextElementSibling!.textContent).toBe("proc-detail");
    expect(el.querySelector('[data-overview-process="p1"]')!.closest(".overview-drop-row")!.classList.contains("open")).toBe(false);
    expect(el.querySelector("[data-overview-contents]")!.closest(".overview-drop-row")!.classList.contains("open")).toBe(false);
    expect(el.querySelectorAll(".overview-drop")).toHaveLength(2);
    expect(el.textContent).toContain("Background");
  });

  it("are closed when nothing is open, each row with its chevron", () => {
    const el = toEl(api.overviewHtml({ context: status, asked: 1, processes: [{ id: "p1", command: "x" }] }));
    expect(el.querySelectorAll(".overview-drop")).toHaveLength(0);
    expect(el.querySelectorAll(".overview-chevron")).toHaveLength(3);
  });
});
