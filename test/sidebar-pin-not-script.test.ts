// A sidebar pin's icon and name can come from the agent, so from any page it
// read, and one stored earlier is still there. Here the real app.js loads the
// stored pins and draws them with inline handlers running, as in the app
// window: both must only ever be text, and a click must open that exact pin.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const publicFile = (...path: string[]) => readFileSync(join(process.cwd(), "public", ...path), "utf-8");
const html = publicFile("app.html");
const section = html.slice(html.indexOf('<div id="pinned-section"'), html.indexOf("<!-- Personal agents:"));
// app.html's order: apps.js comes last, so its esc() is the one every page uses.
const scripts = ["shared-escape.js", "app.js", "apps.js"].map((name) => publicFile("js", name));

interface Clickable { click(): void }

async function drawPins(pins: Array<{ name: string; icon?: string; url: string }>) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = section;
  const runtime = window as unknown as Record<string, unknown>;
  const planted = vi.fn();
  Object.assign(runtime, {
    planted,
    AUTH_TOKEN: "token",
    fetch: async (path: string) => ({ ok: true, json: async () => (path === "/api/sidebar/pins" ? { pins } : {}) }),
    setTimeout: () => 0,
    setInterval: () => 0,
    renderSidebar: () => {},
    startSidebarOrder: () => {},
    checkAuth: () => {},
  });
  for (const script of scripts) window.eval(script);
  const navigate = vi.fn(runtime.navigate as (route: string) => void);
  runtime.navigate = navigate;
  window.eval("loadSidebarPins()");
  await vi.waitFor(() => expect(doc.querySelectorAll("#pinned-list > *").length).toBeGreaterThan(0));
  return { doc, navigate, planted, rows: [...doc.querySelectorAll("#pinned-list > *")] };
}

const pin = (name: string, icon?: string) => ({ name, icon, url: "/apps/demo/" });

describe("a sidebar pin", () => {
  it.each([
    ["an image with a failing source", '<img src="x" onerror="planted()">'],
    ["an element with a click handler", '<b onclick="planted()">go</b>'],
    ["a script", "<script>planted()</script>"],
    ["a way out of the icon", '</span></div><i onclick="planted()">x</i>'],
    ["an already escaped element", "&lt;img src=x onerror=planted()&gt;"],
  ])("shows its icon as text: %s", async (_label, icon) => {
    const { doc, planted, rows } = await drawPins([pin("Demo", icon)]);
    const list = doc.getElementById("pinned-list")!;

    for (const el of list.querySelectorAll("*")) (el as unknown as Clickable).click();
    expect(planted).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect([...list.querySelectorAll("*")].map((el) => el.tagName)).toEqual(["DIV", "SPAN", "SPAN"]);
    expect(list.querySelector(".pinned-icon")!.textContent).toBe(icon);
  });

  it.each([
    ["an ordinary name", "My Calendar"],
    ["a quote and script", "x');planted('"],
    ["an already escaped quote and script", "x&#39;);planted(&#39;"],
    ["a backslash, a quote and script", "x\\');planted('"],
    ["a way out of the attribute", 'x" onmouseover="planted()" x="'],
    ["markup", 'x"><b onclick="planted()">y</b>'],
    ["an apostrophe", "Peter's \"notes\""],
  ])("opens under the exact name it was given: %s", async (_label, name) => {
    const { doc, navigate, planted, rows } = await drawPins([pin(name, "📅"), pin("Other", "🧮")]);

    expect(rows).toHaveLength(2);
    expect(rows[0].getAttributeNames().sort()).toEqual(["class", "data-route", "onclick", "title"]);
    expect(rows[0].getAttribute("title")).toBe(name);
    expect(doc.querySelector(".pinned-name")!.textContent).toBe(name);
    (doc.querySelector(".pinned-name") as unknown as Clickable).click();

    expect(planted).not.toHaveBeenCalled();
    expect(navigate.mock.calls).toEqual([[`pin:${name}`]]);
    expect(rows.map((row) => row.classList.contains("active"))).toEqual([true, false]);
  });

  it("keeps an emoji icon, and has one when none was given", async () => {
    const { doc } = await drawPins([pin("Calendar", "📅"), pin("Notes")]);
    expect([...doc.querySelectorAll(".pinned-icon")].map((el) => el.textContent)).toEqual(["📅", "📌"]);
  });
});
