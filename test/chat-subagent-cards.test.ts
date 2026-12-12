// @vitest-environment happy-dom
//
// A reply that started workers shows a live card per worker
// (public/js/chat-subagent-cards.js): a worker showed in the chat only as a
// line in the folded activity group (2026-12-11).
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
type Rec = Record<string, unknown>;
let api: {
  subagentIdsOf: (events: Rec[]) => string[];
  subagentCardHtml: (id: string, rec: Rec | undefined, now: number) => string;
  renderSubagentCards: (body: HTMLElement, events: Rec[]) => HTMLElement | null;
  feeds: Record<string, Rec>;
};

beforeAll(() => {
  const src = ["shared-escape.js", "chat-agent-feeds-render.js", "chat-agent-feeds-ambient.js", "chat-agent-feeds-jobs.js", "chat-subagent-cards.js"]
    .map((f) => readFileSync(join(here, "../public/js/" + f), "utf8")).join("\n");
  api = new Function("agentFeedsData", src + "\nreturn { subagentIdsOf, subagentCardHtml, renderSubagentCards, feeds: agentFeedsData };")({});
});

const NOW = 1_700_000_000_000;
const spawned = (result: string, status = "ok") => ({ type: "end", name: "agent_spawn", status, result });

describe("worker cards", () => {
  it("are the workers the turn's agent_spawn calls started, once each", () => {
    expect(api.subagentIdsOf([
      spawned("Agent spawned: run-a1\nName: Researcher"),
      spawned("Asked Maya (run run-b2).\n\nA personal agent…"),
      spawned("Agent spawned: run-a1"),
      spawned("Failed to spawn agent: no", "error"),
      { type: "end", name: "bash", result: "Agent spawned: nope" },
    ])).toEqual(["run-a1", "run-b2"]);
  });

  it("show a running worker's name, status, task, time, tokens and tool uses, with Open and Stop", () => {
    const rec = { id: "run-a1", name: "Researcher", status: "working", currentTask: "find <the> docs", startedAt: NOW - 65_000, totalTokens: 12_000, output: "" };
    const el = document.createElement("div");
    el.innerHTML = api.subagentCardHtml("run-a1", rec, NOW);
    expect(el.querySelector(".subagent-name")!.textContent).toBe("Researcher");
    expect(el.querySelector(".subagent-task")!.textContent).toBe("find <the> docs");
    expect(el.textContent).toContain("12.0k tokens");
    expect(el.textContent).toContain("1m");
    expect(el.querySelector('[data-subagent-open="run-a1"]')).not.toBeNull();
    expect(el.querySelector('[data-agent-action="cancel"][data-agent-id="run-a1"]')).not.toBeNull();
  });

  it("have no Stop once the worker ended, and say so when the panel does not hold it", () => {
    const el = document.createElement("div");
    el.innerHTML = api.subagentCardHtml("run-a1", { id: "run-a1", name: "R", status: "completed", startedAt: NOW - 5000, endedAt: NOW }, NOW);
    expect(el.querySelector("[data-agent-action]")).toBeNull();
    expect(el.textContent).toContain("Completed");
    el.innerHTML = api.subagentCardHtml("run-z", undefined, NOW);
    expect(el.textContent).toContain("Not running in this window");
  });

  it("are drawn under the reply, one per worker", () => {
    const body = document.createElement("div");
    api.renderSubagentCards(body, [spawned("Agent spawned: run-a1"), spawned("Agent spawned: run-c3")]);
    expect([...body.querySelectorAll("[data-subagent-id]")].map((c) => c.getAttribute("data-subagent-id"))).toEqual(["run-a1", "run-c3"]);
    expect(api.renderSubagentCards(document.createElement("div"), [])).toBeNull();
  });
});
