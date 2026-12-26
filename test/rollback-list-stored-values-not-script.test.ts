// Captures and merges are listed from files on disk, and the list hands back
// whatever a line holds. Here the real script draws them in a window where
// inline handlers run, and the button is clicked: a stored value may only ever
// be text, or data sent on unchanged.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const script = readFileSync(join(process.cwd(), "public", "js", "settings-rollback.js"), "utf-8");

function openPage(answers: Record<string, unknown>) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = `<div id="rollback-list"></div><div id="merge-list"></div>`;
  const runtime = window as unknown as Record<string, unknown>;
  const posts: Array<{ url: string; body: unknown }> = [];
  runtime.apiFetch = async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST") posts.push({ url, body: JSON.parse(init.body ?? "null") });
    return { ok: true, json: async () => answers[url.split("?")[0]] };
  };
  const confirm = vi.fn(() => true);
  const planted = vi.fn();
  Object.assign(runtime, { confirm, planted, alert: vi.fn(), setTimeout: () => 0 });
  window.eval(script);
  return { window, doc, posts, confirm, planted };
}

const VALUES: Array<[string, string]> = [
  ["an ordinary id", "call_abc|fc_1.2"],
  ["a quote and script", "call_1');planted('"],
  ["a quote, script and a comment", "call_1');planted();//"],
  ["an already escaped quote and script", "call_1&#39;);planted(&#39;"],
  ["a backslash, a quote and script", "call_1\\');planted();//"],
  ["a way out of the attribute", "x\" onfocus=\"planted()\" autofocus x=\""],
  ["markup", "x\"><b id=\"planted-markup\" onclick=\"planted()\"></b>"],
];

const click = (el: unknown) => (el as { click(): void }).click();

describe("the Rollback list in Settings", () => {
  it.each(VALUES)("undoes exactly the call whose button is clicked: %s", async (_label, id) => {
    const page = openPage({
      "/api/rollback/list": { entries: [{ toolCallId: id, tool: "write", ts: 1, restored: false, artifacts: [{ type: "created", original: "C:/a.txt" }] }] },
      "/api/rollback/undo": { ok: true },
    });
    await page.window.eval("loadRollbackList()");
    const list = page.doc.getElementById("rollback-list")!;
    const buttons = list.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(list.textContent).toContain(id);

    click(buttons[0]);

    expect(page.planted).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(buttons[0].textContent).toBe("Undone"));
    expect(page.doc.getElementById("planted-markup")).toBeNull();
    expect(page.confirm.mock.calls).toEqual([[expect.stringContaining(`Undo ${id}?`)]]);
    expect(page.posts).toEqual([{ url: "/api/rollback/undo", body: { toolCallId: id } }]);
  });

  it.each(VALUES)("shows a stored tool, path and reason as text: %s", async (_label, value) => {
    const entry = { toolCallId: "call_1", ts: 1, restored: true };
    const page = openPage({
      "/api/rollback/list": {
        entries: [
          { ...entry, tool: value, artifacts: ["file-backup", "created", "final"].map((type) => ({ type, original: value })) },
          { ...entry, tool: "bash", artifacts: [{ type: "none", reason: value }] },
          { ...entry, tool: "bash", artifacts: [{ type: value }] },
        ],
      },
    });
    await page.window.eval("loadRollbackList()");
    const list = page.doc.getElementById("rollback-list")!;
    expect(list.textContent!.split(value)).toHaveLength(7);
    expect(list.querySelector("b, button, [onclick], [onfocus]")).toBeNull();
  });
});

describe("the worker merges list in Settings", () => {
  it.each(VALUES)("steps exactly the merge whose button is clicked: %s", async (_label, value) => {
    const page = openPage({
      "/api/merges/list": { merges: [{ agentId: value, branch: value, baseBranch: value, label: value, repoRoot: value, at: 1, files: ["a"], state: "merged" }] },
      "/api/merges/step": { ok: true, action: "undo", text: "Undo it?" },
    });
    await page.window.eval("loadMergeList()");
    const list = page.doc.getElementById("merge-list")!;
    expect(list.textContent!.split(value)).toHaveLength(5);
    click(list.querySelector("button"));
    await vi.waitFor(() => expect(page.posts).toHaveLength(2));
    expect(page.planted).not.toHaveBeenCalled();
    expect(page.doc.getElementById("planted-markup")).toBeNull();
    expect(page.posts.map((p) => p.body)).toEqual([{ agentId: value, preview: true }, { agentId: value, action: "undo" }]);
  });
});
