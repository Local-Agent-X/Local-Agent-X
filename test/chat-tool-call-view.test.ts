// @vitest-environment happy-dom
//
// An opened tool card shows the call itself above its result
// (public/js/chat-tool-call-view.js): a card showed a 50-character summary and
// the first 200 characters of the result, and the command, the edit and the
// rest of the output were nowhere (2026-12-11).
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
type Rec = Record<string, unknown>;
let api: {
  toolCallInput: (name: string, args: unknown) => Rec;
  toolCallViewHtml: (view: Rec) => string;
  toolResultFacts: (name: string, md: Rec) => string;
  turnUsageLabel: (t: Rec | null) => string;
  decorateToolCard: (card: HTMLElement, te: Rec, endEvt: Rec | null, progress?: Rec) => void;
};

beforeAll(() => {
  const src = ["shared-escape.js", "chat-turn-flow.js", "chat-tool-call-view.js"].map((f) => readFileSync(join(here, "../public/js/" + f), "utf8")).join("\n");
  api = new Function(src + "\nreturn { toolCallInput, toolCallViewHtml, toolResultFacts, turnUsageLabel, decorateToolCard };")();
});

const toEl = (html: string) => { const h = document.createElement("div"); h.innerHTML = html; return h; };
const cmd = "npm rebuild better-sqlite3 > rebuild.log 2>&1 && npx vitest run --maxWorkers=2 <x>";

describe("the call", () => {
  it("is a shell command whole, with where it runs, escaped", () => {
    expect(api.toolCallInput("bash", { command: cmd, cwd: "C:/w" })).toMatchObject({ kind: "shell", text: cmd, sub: "in C:/w", copy: cmd });
    const el = toEl(api.toolCallViewHtml({ name: "bash", args: JSON.stringify({ command: cmd }), running: true, startedMs: 1 }));
    expect(el.querySelector(".tool-io-shell")!.textContent).toBe(cmd);
    expect(el.querySelector(".tool-io-shell")!.innerHTML).not.toContain("<x>");
  });

  it("is an edit as its diff, and the diff it made once it has one", () => {
    const input = api.toolCallInput("edit", { path: "a.ts", old_string: "x\ny", new_string: "z" });
    expect(input.kind).toBe("diff");
    expect((input.diff as Array<{ sign: string }>).map((l) => l.sign)).toEqual(["-", "-", "+"]);
    const md = { fileChange: { path: "a.ts", created: false, added: 1, removed: 1, hunks: [{ oldStart: 4, newStart: 4, lines: [" keep", "-x", "+z"] }] } };
    const el = toEl(api.toolCallViewHtml({ name: "edit", args: { path: "a.ts", old_string: "x", new_string: "z" }, running: false, metadata: md, facts: api.toolResultFacts("edit", md) }));
    expect([...el.querySelectorAll(".tool-io-diff span")].map((s) => s.className)).toEqual(["gap", "ctx", "del", "add"]);
    expect(el.querySelector(".tool-io-state")!.textContent).toContain("+1 −1");
  });

  it("is the file and lines read, the pattern searched and the address fetched", () => {
    expect(api.toolCallInput("read", { path: "src/a.ts", offset: 40, limit: 20 })).toMatchObject({ kind: "path", path: "src/a.ts", sub: "from line 40, 20 lines" });
    expect(api.toolCallInput("grep", { pattern: "foo\\(", path: "src" })).toMatchObject({ text: "foo\\(", sub: "in src" });
    expect(api.toolCallInput("web_fetch", { url: "https://x.dev" })).toMatchObject({ text: "https://x.dev" });
    expect(api.toolCallInput("setting", { key: "theme" })).toMatchObject({ kind: "json" });
  });
});

describe("its state and actions", () => {
  it("runs with a clock, Copy, live output and Run in background", () => {
    const el = toEl(api.toolCallViewHtml({ name: "bash", args: { command: "sleep 9" }, running: true, startedMs: 5, liveOutput: "line 1\nline 2" }));
    expect(el.querySelector(".tool-io-state.running")!.getAttribute("data-tool-started")).toBe("5");
    expect(el.querySelector("[data-tool-copy]")).not.toBeNull();
    expect(el.querySelector("[data-tool-background]")).not.toBeNull();
    expect(el.querySelector(".tool-io-live pre")!.textContent).toBe("line 1\nline 2");
  });

  it("ends with how long it took, its exit code, and Show all output for a cut result", () => {
    const el = toEl(api.toolCallViewHtml({ name: "bash", args: { command: "x" }, toolCallId: "c1", running: false, durationMs: 3200, exitCode: 1, failed: true, resultCut: true }));
    expect(el.querySelector(".tool-io-state")!.textContent).toBe("Failed in 3s · exit 1");
    expect(el.querySelector('[data-tool-full="c1"]')).not.toBeNull();
    expect(el.querySelector("[data-tool-background]")).toBeNull();
  });

  it("says what a result's metadata says", () => {
    expect(api.toolResultFacts("grep", { match_count: 3 })).toBe("3 matches");
    expect(api.toolResultFacts("glob", { count: 1, capped: true })).toBe("1 file (capped)");
    expect(api.toolResultFacts("read", { total_lines: 400, lines_shown: 50 })).toBe("50 of 400 lines");
    expect(api.toolResultFacts("web_fetch", { status: 200, bytes: 4096 })).toBe("HTTP 200 · 4 KB");
    expect(api.toolResultFacts("bash", {})).toBe("");
  });

  it("fills a card once, after its header, and keeps the live output folded if the user folded it", () => {
    const card = document.createElement("div");
    card.innerHTML = '<div class="tool-header"></div><div class="tool-detail"></div>';
    const te = { name: "bash", args: { command: "npm test" }, toolCallId: "c1", startedMs: Date.now() - 2000 };
    api.decorateToolCard(card, te, null, { toolCallId: "c1", output: "a" });
    expect(card.children[1].className).toBe("tool-io");
    card.querySelector<HTMLDetailsElement>(".tool-io-live")!.open = false;
    api.decorateToolCard(card, te, null, { toolCallId: "c1", output: "a\nb" });
    expect(card.querySelectorAll(".tool-io")).toHaveLength(1);
    expect(card.querySelector<HTMLDetailsElement>(".tool-io-live")!.open).toBe(false);
    expect(card.querySelector(".tool-io-live pre")!.textContent).toBe("a\nb");
  });

  it("does not show another call's live output", () => {
    const card = document.createElement("div");
    card.innerHTML = '<div class="tool-header"></div>';
    api.decorateToolCard(card, { name: "bash", args: { command: "x" }, toolCallId: "c2" }, null, { toolCallId: "c1", output: "theirs" });
    expect(card.querySelector(".tool-io-live")).toBeNull();
  });
});

describe("what a finished turn took", () => {
  it("is its time and tokens, and nothing when unknown", () => {
    expect(api.turnUsageLabel({ durationMs: 134_000, tokens: 48_200 })).toBe("Worked 2m 14s · 48.2k tokens");
    expect(api.turnUsageLabel({ durationMs: null, tokens: 900 })).toBe("900 tokens");
    expect(api.turnUsageLabel(null)).toBe("");
  });
});

describe("the path on a card", () => {
  it("opens the file at the lines read, or at the first change an edit made", () => {
    const read = toEl(api.toolCallViewHtml({ name: "read", args: { path: "src/a.ts", offset: 40, limit: 20 }, running: false }));
    const link = read.querySelector<HTMLElement>("[data-open-file]")!;
    expect([link.getAttribute("data-open-file"), link.getAttribute("data-line"), link.getAttribute("data-end-line")]).toEqual(["src/a.ts", "40", "59"]);
    const md = { fileChange: { path: "a.ts", added: 1, removed: 0, hunks: [{ oldStart: 7, newStart: 8, lines: ["+x"] }] } };
    const edit = toEl(api.toolCallViewHtml({ name: "edit", args: { path: "a.ts", old_string: "", new_string: "x" }, running: false, metadata: md }));
    expect(edit.querySelector("[data-open-file]")!.getAttribute("data-line")).toBe("8");
  });
});
