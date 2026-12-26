// A run is read back from a file that a sync pull can write, so its id can be
// anything. Here the real Run Traces script draws the list in a window where
// inline handlers run, and Expand is clicked: an id may only ever be text, or
// data handed on unchanged to the trace request.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const pageScript = readFileSync(join(process.cwd(), "public", "js", "settings-run-traces.js"), "utf-8");

const HOSTILE: Array<[string, string]> = [
  ["a quote and script", "x');window.__p=1;('"],
  ["a quote, script and a comment", "x');window.__p=1;//"],
  ["an already escaped quote and script", "x&#39;);window.__p=1;(&#39;"],
  ["a backslash, a quote and script", "x\\');window.__p=1;//"],
  ["a double quote and a handler", `x" onclick="window.__p=1`],
  ["markup", "<img src=x onerror=window.__p=1>"],
];
const IDS: Array<[string, string]> = [["an ordinary id", "agent-1a2b"], ...HOSTILE];

const run = (id: string) => ({ id, role: "coder", name: "Coder", task: "t", status: "succeeded", startedAt: 1000, completedAt: 3000 });

/** The list as drawn from `ids`; every trace asked for is answered with `events`. */
async function openList(ids: string[], events: unknown[] = []) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = '<div id="run-traces-list"></div>';
  const runtime = window as unknown as Record<string, unknown>;
  const asked: string[] = [];
  runtime.apiFetch = async (path: string) => {
    if (path.startsWith("/api/runs/recent")) return { ok: true, json: async () => ({ runs: ids.map(run) }) };
    asked.push(path);
    return { ok: true, json: async () => ({ events }) };
  };
  window.eval(pageScript);
  await (runtime.loadRunTracesList as () => Promise<void>)();
  const buttons = [...doc.querySelectorAll("#run-traces-list button")] as unknown as HTMLButtonElement[];
  const hosts = [...doc.querySelectorAll('[id^="run-trace-"]')] as unknown as HTMLElement[];
  return { doc, runtime, asked, buttons, hosts };
}

const tracePath = (id: string) => `/api/runs/${encodeURIComponent(id)}/trace`;

describe("a stored run in Settings, Run Traces", () => {
  it.each(IDS)("expands and collapses its own trace, asked for once: %s", async (_label, id) => {
    const page = await openList(["other-run", id]);
    const [otherHost, host] = page.hosts;
    const button = page.buttons[1];

    button.click();
    expect(page.runtime.__p).toBeUndefined();
    expect(page.asked).toEqual([tracePath(id)]);
    expect([host.style.display, otherHost.style.display]).toEqual(["block", "none"]);
    expect(button.textContent).toBe("Collapse");
    await vi.waitFor(() => expect(host.textContent).toContain("No trace events recorded"));

    button.click();
    expect(host.style.display).toBe("none");
    expect(button.textContent).toBe("Expand");

    button.click();
    expect(host.style.display).toBe("block");
    expect(page.asked).toHaveLength(1);
    expect(page.runtime.__p).toBeUndefined();
  });

  it.each(HOSTILE)("draws the same elements and handlers as for an honest id: %s", async (_label, id) => {
    const shape = async (drawn: string) => {
      const { doc } = await openList([drawn]);
      return [...doc.querySelectorAll("#run-traces-list *")].map((el) =>
        [el.tagName, ...[...el.attributes].map((a) => (a.name.startsWith("on") ? `${a.name}=${a.value}` : a.name))]);
    };
    expect(await shape(id)).toEqual(await shape("agent-1a2b"));
  });
});

describe("the tool calls of an expanded trace", () => {
  it.each(HOSTILE)("are only ever text, and open on a click: %s", async (_label, text) => {
    const page = await openList(["r1"], [
      { type: "run_start", ts: 1, role: text, task: text },
      { type: "tool_call_started", ts: 2, toolCallId: text, toolName: text, risk: text, decision: text, args: text },
      { type: "tool_call_completed", ts: 3, toolCallId: text, ok: false, durationMs: text, error: text, resultPreview: text },
      { type: "run_end", ts: 4, status: text, tokensUsed: text },
    ]);
    page.buttons[0].click();
    const host = page.hosts[0];
    await vi.waitFor(() => expect(host.querySelector("[onclick]")).not.toBeNull());

    const row = host.querySelector("[onclick]") as HTMLElement;
    const detail = row.nextElementSibling as HTMLElement;
    expect(row.querySelector("strong")!.textContent).toBe(text);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelectorAll("[onclick]")).toHaveLength(1);
    row.click();
    expect(detail.style.display).toBe("block");
    row.click();
    expect(detail.style.display).toBe("none");
    expect(page.runtime.__p).toBeUndefined();
  });
});
