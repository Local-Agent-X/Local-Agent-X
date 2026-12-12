// @vitest-environment happy-dom
//
// The side panel's Overview (side-overview.js): what the chat on screen is
// doing, its project's plan and spec to read, its context and background
// work. A build wrote its spec and plan and the owner had no way to read them
// but to ask (2026-11-25). Pure producers, loaded via a Function factory like
// the chat-agent-feeds-*.test.ts files.
import { describe, it, expect, beforeAll } from "vitest";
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
  overviewContextParts: (status: Rec | null, breakdown: Rec | null) => { total: number; measured: boolean; rows: { key: string; tokens: number; count: number; share: number }[] };
  overviewContextHtml: (status: Rec | null, breakdown: Rec | null) => string;
  overviewProcessHtml: (p: Rec | null, now: number) => string;
  overviewFileHtml: (f: Rec | null, req: Rec) => string;
  overviewContentsHtml: (items: Rec[]) => string;
};

beforeAll(() => {
  const src =
    readFileSync(join(here, "../public/js/shared-escape.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/chat-agent-feeds-render.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/chat-agent-feeds-ambient.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/chat-agent-feeds-jobs.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/side-overview-detail.js"), "utf8") + "\n" +
    readFileSync(join(here, "../public/js/side-overview.js"), "utf8");
  // eslint-disable-next-line no-new-func
  api = new Function("md", src + "\nreturn { overviewWork, overviewSortDocs, overviewHtml, overviewDocHtml, overviewDocToOpen, overviewContextParts, overviewContextHtml, overviewProcessHtml, overviewFileHtml, overviewContentsHtml };")((t: string) => `<p>${t}</p>`);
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
// showed a cut-off command that opened nothing.
describe("Context detail", () => {
  const breakdown = { messages: 12, parts: [
    { key: "summary", tokens: 0, count: 0 }, { key: "user", tokens: 2_000, count: 4 }, { key: "replies", tokens: 3_000, count: 4 },
    { key: "toolCalls", tokens: 1_000, count: 6 }, { key: "toolResults", tokens: 14_000, count: 6 },
  ], tools: [{ name: "read_file", tokens: 10_000, calls: 4 }, { name: "bash", tokens: 4_000, calls: 2 }] };

  it("is the conversation's parts, and the instructions and tools as the rest of the measured total", () => {
    const view = api.overviewContextParts({ usedTokens: 100_000, maxTokens: 500_000, percentage: 20 }, breakdown);
    expect(view.total).toBe(100_000);
    expect(view.rows.map((r) => [r.key, r.tokens, r.share])).toEqual([
      ["base", 80_000, 80], ["user", 2_000, 2], ["replies", 3_000, 3], ["toolCalls", 1_000, 1], ["toolResults", 14_000, 14],
    ]);
  });

  it("never shows a negative rest when the estimate runs over the measurement, or makes one up unmeasured", () => {
    expect(api.overviewContextParts({ usedTokens: 10_000 }, breakdown).rows.find((r) => r.key === "base")).toBeUndefined();
    const unmeasured = api.overviewContextParts(null, breakdown);
    expect(unmeasured.measured).toBe(false);
    expect(unmeasured.total).toBe(20_000);
  });

  it("renders the parts and the tools that take the most, to drop down under its row", () => {
    const el = toEl(api.overviewContextHtml({ usedTokens: 100_000, maxTokens: 500_000, percentage: 20 }, breakdown));
    expect(el.querySelector("[data-overview-back]")).toBeNull();
    expect(el.textContent).toContain("Instructions and tools");
    expect(el.textContent).toContain("Tool results");
    expect([...el.querySelectorAll(".overview-tool-name")].map((e) => e.textContent)).toEqual(["read_file", "bash"]);
    expect(toEl(api.overviewContextHtml(null, null)).textContent).toContain("Reading this chat");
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
