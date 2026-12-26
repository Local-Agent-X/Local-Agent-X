// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * The Agents page escapes what a role is called and says about itself: anyone
 * who can create a role (a chat, through agent_create) chooses that text, and
 * the page puts it inside double-quoted attributes. The real modules under
 * public/js/agents/ draw into a real DOM; only the server's answer is a stand-in.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";

const NAME = 'He said "hi"';
const DESCRIPTION = 'x" onmouseover="window.__planted=1';
const ROLE = `coder' & "tester" <b>`;
const TOOLS = ["read", 'mcp_"x"_*'];
const PROMPT = `Say "hello", it's </textarea><img src=x onerror="window.__planted=1">`;

const role = (id: string, builtIn: boolean) => ({ id, builtIn, name: NAME, role: ROLE, description: DESCRIPTION, systemPrompt: PROMPT, allowedTools: TOOLS, icon: "" });

let esc: (s?: unknown) => string;
let templates: {
  loadAgentTemplates: () => Promise<void>;
  showTemplateForm: (existing?: unknown) => void;
  saveTemplate: (id: string) => Promise<void>;
};

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const handlerNames = (root: Element) => [...root.querySelectorAll("*")].flatMap((el) => el.getAttributeNames()).filter((n) => n.startsWith("on") && n !== "onclick");

beforeAll(async () => {
  esc = new Function(readFileSync(join(process.cwd(), "public", "js", "shared-escape.js"), "utf8") + "\nreturn esc;")();
  Object.assign(globalThis, { esc });
  // @ts-expect-error a page module, plain JS without types
  templates = await import("../public/js/agents/templates.js");
});

beforeEach(() => {
  document.body.innerHTML = `
    <span id="agents-templates-count"></span><div id="agents-templates-list"></div>
    <div id="agents-detail-overlay"></div>
    <div id="agents-detail-panel"><div id="agents-detail-view"></div><div id="agents-template-form"></div></div>`;
  vi.stubGlobal("API", "");
  vi.stubGlobal("AUTH_TOKEN", "t");
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("esc on the Agents page", () => {
  it.each([
    ['"', "&quot;"],
    ["'", "&#39;"],
    ["<", "&lt;"],
    [">", "&gt;"],
    ["&", "&amp;"],
    ["&quot;", "&amp;quot;"],
    [`<a href="x" title='y'>&</a>`, "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;"],
  ])("escapes %s", (raw, escaped) => { expect(esc(raw)).toBe(escaped); });

  it.each([[undefined, ""], [null, ""], ["", ""], [0, ""], [42, "42"]])("turns %s into %j", (raw, text) => { expect(esc(raw)).toBe(text); });

  it("leaves plain text as it is", () => {
    const plain = "Code Reviewer: caf\u00e9, 100% (v2) \u{1F916}\nnext line";
    expect(esc(plain)).toBe(plain);
  });
});

describe("a role whose name and description hold quotes", () => {
  it("is drawn as a chip with its exact words and no handler of its own", async () => {
    vi.stubGlobal("fetch", async () => ({ json: async () => [role("r1", false), role("r2", true)] }));
    await templates.loadAgentTemplates();
    const list = byId("agents-templates-list");
    const chips = [...list.querySelectorAll<HTMLButtonElement>("button.hub-role")];
    expect(chips).toHaveLength(2);
    expect(list.querySelector("[onmouseover]")).toBeNull();
    expect(handlerNames(list)).toEqual([]);
    for (const chip of chips) {
      expect(chip.title).toBe(DESCRIPTION);
      expect(chip.querySelector(".hub-role-name")!.textContent).toBe(NAME);
    }
  });

  it("opens in the form with every field whole, and Update saves the same words", async () => {
    const puts: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") puts.push(JSON.parse(String(init.body)));
      return { json: async () => [] };
    });
    templates.showTemplateForm(role("r1", false));
    const form = byId("agents-template-form");
    expect(form.querySelector("[onmouseover]")).toBeNull();
    expect(handlerNames(form)).toEqual([]);
    expect(byId<HTMLInputElement>("tpl-name").value).toBe(NAME);
    expect(byId<HTMLInputElement>("tpl-role").value).toBe(ROLE);
    expect(byId<HTMLInputElement>("tpl-desc").value).toBe(DESCRIPTION);
    expect(byId<HTMLInputElement>("tpl-tools").value).toBe(TOOLS.join(", "));
    expect(byId<HTMLTextAreaElement>("tpl-prompt").value).toBe(PROMPT);

    await templates.saveTemplate("r1");
    expect(puts).toEqual([{ name: NAME, role: ROLE, description: DESCRIPTION, systemPrompt: PROMPT, allowedTools: TOOLS }]);
  });
});
