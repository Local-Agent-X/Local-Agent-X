// Role, run and issue ids are read back from files that a sync pull can write,
// so an id can hold path segments, a query or a fragment. Here the Agents page's
// real modules run with every request recorded: whatever a stored id says, the
// request goes to that one role, run or issue, or it is not sent at all.
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { Window } from "happy-dom";

const ORIGIN = "http://127.0.0.1:1";
interface Sent { method: string; url: string }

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

/** The page with `answer` as what every GET returns; confirm always says yes. */
function openPage(answer: unknown) {
  const window = new Window({
    url: ORIGIN,
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = `<select id="agents-filter-status"><option value="" selected></option></select>
    <div id="agents-history-list"></div><div id="agents-templates-list"></div>
    <div id="agents-detail-panel"><div id="agents-detail-view"></div><div id="agents-template-form"></div></div>`;
  const sent: Sent[] = [];
  const alerts: string[] = [];
  const runtime = window as unknown as Record<string, unknown>;
  runtime.API = "";
  runtime.AUTH_TOKEN = "test";
  runtime.confirm = () => true;
  runtime.alert = (text: string) => { alerts.push(text); };
  runtime.setTimeout = () => 0;
  runtime.fetch = async (url: string, init?: { method?: string }) => {
    sent.push({ method: init?.method ?? "GET", url });
    return { json: async () => answer };
  };
  window.eval(readFileSync(join(process.cwd(), "public", "js", "shared-escape.js"), "utf8"));
  window.eval(pageScript);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const call = async (name: string, ...args: unknown[]) => {
    await (runtime[name] as (...a: unknown[]) => unknown)(...args);
    await settle();
  };
  const click = async (label: string) => {
    const button = [...doc.querySelectorAll("button")].find((b) => b.textContent!.trim() === label);
    if (!button) throw new Error(`no button "${label}"`);
    button.click();
    await settle();
  };
  return { window, doc, sent, alerts, call, click, settle };
}
type Page = ReturnType<typeof openPage>;

const role = (id: string) => ({ id, name: "Mine", role: "coder", description: "d", systemPrompt: "p", allowedTools: [], builtIn: false });
const run = (id: string) => ({
  id, status: "succeeded", role: "coder", name: "Coder", task: "t", startedAt: 1000, completedAt: 3000, toolsUsed: [], tokensUsed: 7, result: "ok",
});
const issue = (id: string) => ({
  id, status: "open", title: "Fix it", assignee: "coder", priority: "high", createdBy: "user", createdAt: 1, description: "d", comments: [],
});

interface Action {
  name: string;
  method: string;
  prefix: string;
  suffix?: string;
  /** Every request an ordinary id has always made, the action's own first. */
  ordinary: string[];
  /** Refused ids: what the user sees. */
  refusal: "alert" | string;
  open: (id: string) => Promise<Page>;
  act: (page: Page, id: string) => Promise<void>;
}

const openRole = async (id: string) => {
  const page = openPage([role(id)]);
  await page.call("showTemplateDetail", id);
  return page;
};
const openRun = async (id: string) => {
  const page = openPage(run(id));
  await page.call("showAgentDetail", "opened");
  return page;
};
const openIssue = async (id: string) => {
  const page = openPage(issue(id));
  await page.call("showIssueDetail", "opened");
  return page;
};

const ACTIONS: Action[] = [
  {
    name: "Update on a role", method: "PUT", prefix: "/api/agents/templates/", refusal: "alert",
    ordinary: ["PUT /api/agents/templates/writer-1", "GET /api/agents/templates"],
    open: openRole, act: (page) => page.click("Update"),
  },
  {
    name: "Delete on a role", method: "DELETE", prefix: "/api/agents/templates/", refusal: "alert",
    ordinary: ["DELETE /api/agents/templates/writer-1", "GET /api/agents/templates"],
    open: openRole, act: (page) => page.click("Delete"),
  },
  {
    name: "opening a run", method: "GET", prefix: "/api/agents/history/", refusal: "Failed to load agent detail",
    ordinary: ["GET /api/agents/history/writer-1"],
    open: async (id) => openPage(run(id)), act: (page, id) => page.call("showAgentDetail", id),
  },
  {
    name: "Delete Run", method: "DELETE", prefix: "/api/agents/history/", refusal: "alert",
    ordinary: ["DELETE /api/agents/history/writer-1", "GET /api/agents/history?limit=100&status="],
    open: openRun, act: (page) => page.click("Delete Run"),
  },
  {
    name: "opening an issue", method: "GET", prefix: "/api/issues/", refusal: "Failed to load issue",
    ordinary: ["GET /api/issues/writer-1"],
    open: async (id) => openPage(issue(id)), act: (page, id) => page.call("showIssueDetail", id),
  },
  {
    name: "an issue's status", method: "PUT", prefix: "/api/issues/", refusal: "alert",
    ordinary: ["PUT /api/issues/writer-1", "GET /api/issues/writer-1"],
    open: openIssue,
    act: async (page) => {
      const select = page.doc.querySelector("select[data-issue-id]") as unknown as { value: string; dispatchEvent(e: unknown): void };
      select.value = "done";
      select.dispatchEvent(new page.window.Event("change"));
      await page.settle();
    },
  },
  {
    name: "Comment on an issue", method: "POST", prefix: "/api/issues/", suffix: "/comments", refusal: "alert",
    ordinary: ["POST /api/issues/writer-1/comments", "GET /api/issues/writer-1"],
    open: openIssue,
    act: async (page) => {
      (page.doc.getElementById("issue-comment-input") as unknown as { value: string }).value = "hello";
      await page.click("Comment");
    },
  },
  {
    name: "Delete Issue", method: "DELETE", prefix: "/api/issues/", refusal: "alert",
    ordinary: ["DELETE /api/issues/writer-1"],
    open: openIssue, act: (page) => page.click("Delete Issue"),
  },
];

const HOSTILE_IDS = ["../../sessions", "../history", "a/b", "a?x=1", "a#b", "%2e%2e"];
// A role form with no id is a new role with no Delete: those two are tested apart, below.
const UNUSABLE_IDS = ["..", ".", "", "\ud800"];

const requestsOf = async (action: Action, id: string) => {
  const page = await action.open(id);
  page.sent.length = 0;
  await action.act(page, id);
  return page;
};
const lines = (sent: Sent[]) => sent.map((s) => `${s.method} ${s.url}`);
/** What a browser really asks the server for. */
const arrives = (sent: Sent[]) => sent.map((s) => `${s.method} ${new URL(s.url, ORIGIN).pathname}`);

describe.each(ACTIONS)("$name", (action) => {
  it("sends what it always sent for an ordinary id", async () => {
    expect(lines((await requestsOf(action, "writer-1")).sent)).toEqual(action.ordinary);
  });

  it.each(HOSTILE_IDS)("keeps the id %s in one segment of its own route", async (id) => {
    const { sent } = await requestsOf(action, id);
    // The action's request, and for an issue the reload that names the id again.
    const naming = sent.filter((s, i) => i === 0 || action.ordinary[i].includes("writer-1"));
    expect(naming).toHaveLength(action.ordinary.filter((line) => line.includes("writer-1")).length);
    expect(sent[0].method).toBe(action.method);
    for (const [i, { url }] of naming.entries()) {
      const at = new URL(url, ORIGIN);
      const suffix = i === 0 ? action.suffix ?? "" : "";
      expect(at.pathname.startsWith(action.prefix)).toBe(true);
      expect(at.pathname.endsWith(suffix)).toBe(true);
      const segment = at.pathname.slice(action.prefix.length, at.pathname.length - suffix.length);
      expect(segment).not.toContain("/");
      expect(decodeURIComponent(segment)).toBe(id);
      expect(at.search + at.hash).toBe("");
    }
  });

  it.each(UNUSABLE_IDS.filter((id) => id !== "" || !action.name.endsWith("on a role")))(
    "sends nothing for the id %j, and says so", async (id) => {
      const page = await requestsOf(action, id);
      expect(lines(page.sent)).toEqual([]);
      if (action.refusal === "alert") expect(page.alerts).toHaveLength(1);
      else expect(page.doc.getElementById("agents-detail-view")!.textContent).toBe(action.refusal);
    });
});

describe("a delete stays on the thing the dialog named", () => {
  it("Delete on the role ../../sessions does not delete the chats", async () => {
    const { sent } = await requestsOf(ACTIONS.find((a) => a.name === "Delete on a role")!, "../../sessions");
    expect(arrives(sent)).not.toContain("DELETE /api/sessions");
    expect(arrives(sent)[0]).toBe("DELETE /api/agents/templates/..%2F..%2Fsessions");
  });

  it("Delete Run on ../history does not clear every run", async () => {
    const { sent } = await requestsOf(ACTIONS.find((a) => a.name === "Delete Run")!, "../history");
    expect(arrives(sent)).not.toContain("DELETE /api/agents/history");
    expect(arrives(sent)[0]).toBe("DELETE /api/agents/history/..%2Fhistory");
  });
});

describe("the other requests of the page", () => {
  it("a role with no id is a new role: Create posts it", async () => {
    const page = openPage([]);
    await page.call("showTemplateForm", role(""));
    await page.click("Create");
    expect(lines(page.sent)).toEqual(["POST /api/agents/templates", "GET /api/agents/templates"]);
  });

  it("deleting a role with no id sends nothing, and says so", async () => {
    const page = openPage([]);
    await page.call("deleteTemplate", "");
    expect(lines(page.sent)).toEqual([]);
    expect(page.alerts).toHaveLength(1);
  });

  it.each([["working", "working"], ["a&limit=1#b", "a%26limit%3D1%23b"]])("the runs filter %s is one query value", async (status, encoded) => {
    const page = openPage({ runs: [] });
    const option = page.doc.querySelector("#agents-filter-status option")!;
    option.setAttribute("value", status);
    await page.call("loadAgentHistory");
    expect(lines(page.sent)).toEqual([`GET /api/agents/history?limit=100&status=${encoded}`]);
  });
});
