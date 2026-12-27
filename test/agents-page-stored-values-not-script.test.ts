// Issues, runs and roles are read back from files that a sync pull can write,
// so an id or a status can be anything. Here the Agents page's real modules
// draw them in a window where inline handlers run, and every row and button is
// clicked: a stored value may only ever be text, or data handed on unchanged.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { Window } from "happy-dom";

const PLANTED_STATUS = `<img src=x onerror="window.__p=1">`;
const HANDLERS = [
  "showIssueDetail", "updateIssueStatus", "addIssueComment", "deleteIssue",
  "showAgentDetail", "deleteAgentRun", "showTemplateDetail", "saveTemplate", "deleteTemplate",
] as const;
type Handler = typeof HANDLERS[number];

let pageScript = "";
beforeAll(async () => {
  const out = await build({
    stdin: {
      contents: ["issues", "history", "templates"].map((name) => `import "./${name}.js";`).join("\n"),
      resolveDir: join(process.cwd(), "public", "js", "agents"),
    },
    bundle: true, format: "iife", write: false,
  });
  pageScript = out.outputFiles[0].text;
});

/** The page with `answer` as what every GET returns; handlers are recorded, not run, once `record` is called. */
function openPage(answer: unknown) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = `<div id="agents-history-list"></div><div id="agents-templates-list"></div>
    <div id="agents-detail-view"></div><div id="agents-template-form"></div>`;
  const runtime = window as unknown as Record<string, unknown>;
  runtime.API = "";
  runtime.AUTH_TOKEN = "test";
  runtime.fetch = async () => ({ json: async () => answer });
  runtime.setTimeout = () => 0;
  window.eval(readFileSync(join(process.cwd(), "public", "js", "shared-escape.js"), "utf8"));
  window.eval(pageScript);
  const call = (name: string, ...args: unknown[]) => (runtime[name] as (...a: unknown[]) => Promise<void>)(...args);
  const record = () => {
    const calls: Array<[Handler, ...unknown[]]> = [];
    for (const name of HANDLERS) runtime[name] = vi.fn((...args: unknown[]) => { calls.push([name, ...args]); });
    return calls;
  };
  const clickAll = (selector: string) => {
    for (const el of doc.querySelectorAll(`${selector} [onclick]`)) (el as unknown as { click(): void }).click();
  };
  const attributeNames = (selector: string) =>
    [...new Set([...doc.querySelectorAll(`${selector} *`)].flatMap((el) => [...el.attributes].map((a) => a.name)))].sort();
  const handlerTexts = (selector: string) =>
    [...doc.querySelectorAll(`${selector} *`)].flatMap((el) => [...el.attributes].filter((a) => a.name.startsWith("on")).map((a) => a.value));
  return { doc, runtime, call, record, clickAll, attributeNames, handlerTexts };
}

const issue = (id: string, status: string) => ({
  id, status, title: "Fix it", assignee: "coder", priority: "high", createdBy: "user", createdAt: 1, description: "d", comments: [],
});
const run = (id: string, status: string, parentAgentId: string) => ({
  id, status, parentAgentId, role: "coder", name: "Coder", task: "t", startedAt: 1000, completedAt: 3000, toolsUsed: ["read"], tokensUsed: 7, result: "ok",
});
const role = (id: string) => ({
  id, name: "Mine", role: "coder", description: "d", systemPrompt: "p", allowedTools: [], builtIn: false,
});

const HOSTILE_IDS: Array<[string, string]> = [
  ["a quote and script", "LAX-1');window.__p=1;('"],
  ["a quote, script and a comment", "tpl');window.__p=1;//"],
  ["an already escaped quote and script", "x&#39;);window.__p=1;(&#39;"],
  ["a backslash, a quote and script", "x\\');window.__p=1;//"],
  ["markup", "<img src=x onerror=window.__p=1>"],
];
const IDS: Array<[string, string]> = [["an ordinary id", "LAX-1"], ...HOSTILE_IDS];

describe("a stored issue on the Agents page", () => {
  it.each(IDS)("hands its id on as data: %s", async (_label, id) => {
    const page = openPage(issue(id, PLANTED_STATUS));
    await page.call("showIssueDetail", "any");
    const calls = page.record();
    const view = page.doc.getElementById("agents-detail-view")!;

    expect(view.querySelector("img")).toBeNull();
    expect(view.querySelector("h2")!.textContent).toBe(`${id}: Fix it`);
    expect(view.querySelector("h2 + span")!.textContent).toBe(PLANTED_STATUS.toUpperCase());

    page.clickAll("#agents-detail-view");
    const select = view.querySelector("select")! as unknown as HTMLSelectElement;
    select.value = "done";
    select.dispatchEvent(new (page.runtime.Event as typeof Event)("change"));
    expect(calls).toEqual([["addIssueComment", id], ["deleteIssue", id], ["updateIssueStatus", id, "done"]]);
    expect(page.runtime.__p).toBeUndefined();
  });

  it("still shows an honest id and status", async () => {
    const page = openPage(issue("LAX-7", "in-progress"));
    await page.call("showIssueDetail", "LAX-7");
    const view = page.doc.getElementById("agents-detail-view")!;
    expect(view.querySelector("h2")!.textContent).toBe("LAX-7: Fix it");
    expect(view.querySelector("h2 + span")!.textContent).toBe("IN-PROGRESS");
    expect((view.querySelector("select") as unknown as HTMLSelectElement).value).toBe("in-progress");
  });
});

describe("a stored run on the Agents page", () => {
  it.each(IDS)("hands its id and its parent's on as data: %s", async (_label, id) => {
    const parent = `${id}-parent`;
    const stored = run(id, PLANTED_STATUS, parent);
    const page = openPage({ runs: [stored], ...stored });
    await page.call("loadAgentHistory");
    await page.call("showAgentDetail", "any");
    const calls = page.record();
    const view = page.doc.getElementById("agents-detail-view")!;

    expect(page.doc.querySelector("img")).toBeNull();
    expect(view.querySelector("h2 + span")!.textContent).toBe(PLANTED_STATUS.toUpperCase());
    expect(view.textContent).toContain(parent);

    page.clickAll("#agents-history-list");
    page.clickAll("#agents-detail-view");
    expect(calls).toEqual([["showAgentDetail", id], ["showAgentDetail", parent], ["deleteAgentRun", id]]);
    expect(page.runtime.__p).toBeUndefined();
  });

  it("draws a count that is not a number as text", async () => {
    const stored = { ...run("r1", "succeeded", ""), toolsUsed: { length: PLANTED_STATUS }, tokensUsed: PLANTED_STATUS };
    const page = openPage({ runs: [stored], ...stored });
    await page.call("loadAgentHistory");
    await page.call("showAgentDetail", "r1");
    expect(page.doc.querySelector("img")).toBeNull();
    expect(page.doc.getElementById("agents-history-list")!.textContent).toContain(`${PLANTED_STATUS} tools`);
    expect(page.doc.getElementById("agents-detail-view")!.textContent).toContain(PLANTED_STATUS);
  });

  it.each(["working", "succeeded", "failed", "cancelled"])("still marks a run that is %s", async (status) => {
    const stored = run("r1", status, "");
    const page = openPage({ runs: [stored], ...stored });
    await page.call("loadAgentHistory");
    await page.call("showAgentDetail", "r1");
    expect(page.doc.querySelector(".agent-history-item")!.className).toBe(`agent-history-item ${status}`);
    expect(page.doc.querySelector(".agent-status-dot")!.className).toBe(`agent-status-dot ${status}`);
    expect(page.doc.querySelector(".agent-history-meta")!.textContent).toContain("1 tools");
    expect(page.doc.querySelector("#agents-detail-view h2 + span")!.textContent).toBe(status.toUpperCase());
  });

  it.each([PLANTED_STATUS, "modal-overlay hidden", "constructor", "x\" onclick=\"window.__p=1"])("gives an unknown status the neutral class: %s", async (status) => {
    const page = openPage({ runs: [run("r1", status, "")] });
    await page.call("loadAgentHistory");
    expect(page.doc.querySelector(".agent-history-item")!.className).toBe("agent-history-item unknown");
    expect(page.doc.querySelector(".agent-status-dot")!.className).toBe("agent-status-dot unknown");
  });
});

describe("a stored role on the Agents page", () => {
  it.each(IDS)("hands its id on as data: %s", async (_label, id) => {
    const page = openPage([role(id)]);
    await page.call("loadAgentTemplates");
    await page.call("showTemplateDetail", id);
    const calls = page.record();
    expect(page.doc.querySelector("img")).toBeNull();
    expect(page.doc.querySelector(".hub-role-name")!.textContent).toBe("Mine");

    page.clickAll("#agents-templates-list");
    page.clickAll("#agents-template-form");
    expect(calls).toEqual([["showTemplateDetail", id], ["saveTemplate", id], ["deleteTemplate", id]]);
    expect(page.runtime.__p).toBeUndefined();
  });

  it("creates a new role with an empty id", async () => {
    const page = openPage([]);
    page.call("showTemplateForm");
    const calls = page.record();
    page.clickAll("#agents-template-form");
    expect(calls).toEqual([["saveTemplate", ""]]);
  });
});

describe("the markup around a stored value", () => {
  const draw = async (id: string, status: string) => {
    const stored = run(id, status, id);
    const shapes = [];
    for (const [answer, steps, root] of [
      [issue(id, status), [["showIssueDetail", id]], "#agents-detail-view"],
      [{ runs: [stored], ...stored }, [["loadAgentHistory"], ["showAgentDetail", id]], "body"],
      [[role(id)], [["loadAgentTemplates"], ["showTemplateDetail", id]], "body"],
    ] as Array<[unknown, string[][], string]>) {
      const page = openPage(answer);
      for (const [name, ...args] of steps) await page.call(name, ...args);
      shapes.push({ attributes: page.attributeNames(root), handlers: page.handlerTexts(root), elements: page.doc.querySelectorAll(`${root} *`).length });
    }
    return shapes;
  };

  it.each(HOSTILE_IDS)("has the same elements, attributes and handler text as for an honest one: %s", async (_label, id) => {
    expect(await draw(id, PLANTED_STATUS)).toEqual(await draw("LAX-1", "other"));
  });
});
