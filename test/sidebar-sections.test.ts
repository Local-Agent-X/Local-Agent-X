// The sidebar's collapsible sections (public/js/sidebar-sections.js): Pinned
// Apps, Agents, Projects, Messaging and Conversations each fold shut from
// their header, and the choice is remembered per machine.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../public/js/sidebar-sections.js"), "utf8");
const html = readFileSync(join(here, "../public/app.html"), "utf8");
const css = readFileSync(join(here, "../public/css/app.css"), "utf8");

type El = { classes: Set<string>; attrs: Record<string, string> };

function load(stored: Record<string, string> = {}) {
  const els = new Map<string, El>();
  const get = (id: string) => {
    if (!els.has(id)) els.set(id, { classes: new Set(), attrs: {} });
    const e = els.get(id)!;
    return {
      classList: { toggle: (c: string, on: boolean) => { if (on) e.classes.add(c); else e.classes.delete(c); } },
      setAttribute: (k: string, v: string) => { e.attrs[k] = v; },
      getAttribute: (k: string) => e.attrs[k] ?? null,
    };
  };
  const keydown: Array<(e: unknown) => void> = [];
  const document = {
    getElementById: get,
    addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === "keydown") keydown.push(fn); },
  };
  const store = new Map(Object.entries(stored));
  const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
  // eslint-disable-next-line no-new-func
  const api = new Function("document", "localStorage", `${src}; return { toggleSidebarSection, SIDEBAR_SECTIONS };`)(document, localStorage);
  return { api, els, store, keydown };
}

describe("sidebar-sections.js", () => {
  it("opens every section by default, and folds one shut as it was left last time", () => {
    const { els } = load({ lax_agents_collapsed: "1" });
    expect(els.get("agents-section")!.classes.has("collapsed")).toBe(true);
    expect(els.get("agents-header")!.attrs["aria-expanded"]).toBe("false");
    for (const id of ["pinned-section", "projects-section", "mobile-section", "chats-header"]) {
      expect(els.get(id)!.classes.has("collapsed"), id).toBe(false);
    }
  });

  it("a header click folds its section shut and remembers it, a second opens it again", () => {
    const { api, els, store } = load();
    let stopped = false;
    api.toggleSidebarSection("conversations", { stopPropagation() { stopped = true; } });
    expect(stopped).toBe(true);
    expect(els.get("chats-header")!.classes.has("collapsed")).toBe(true);
    expect(store.get("lax_conversations_collapsed")).toBe("1");
    api.toggleSidebarSection("conversations");
    expect(els.get("chats-header")!.classes.has("collapsed")).toBe(false);
    expect(els.get("chats-header")!.attrs["aria-expanded"]).toBe("true");
    expect(store.get("lax_conversations_collapsed")).toBe("0");
  });

  it("keeps the keys Projects and Messaging were remembered under before", () => {
    const { els } = load({ lax_projects_collapsed: "1", lax_mobile_collapsed: "1" });
    expect(els.get("projects-section")!.classes.has("collapsed")).toBe(true);
    expect(els.get("mobile-section")!.classes.has("collapsed")).toBe(true);
  });

  it("Enter or Space on a focused header toggles it", () => {
    const { els, keydown } = load();
    const header = { getAttribute: () => "pinned", closest: () => header };
    let prevented = false;
    keydown[0]({ key: "Enter", target: header, preventDefault() { prevented = true; } });
    expect(prevented).toBe(true);
    expect(els.get("pinned-section")!.classes.has("collapsed")).toBe(true);
    keydown[0]({ key: "a", target: header, preventDefault() {} });
    expect(els.get("pinned-section")!.classes.has("collapsed")).toBe(true);
  });

  it("every section's header in the page toggles it, and the stylesheet hides its list when folded", () => {
    const { api } = load();
    for (const [name, s] of Object.entries(api.SIDEBAR_SECTIONS as Record<string, { el: string; header: string }>)) {
      expect(html, name).toMatch(new RegExp(`id="${s.header}"[^>]*data-sidebar-section="${name}"[^>]*onclick="toggleSidebarSection\\('${name}', event\\)"`));
    }
    for (const rule of ["#pinned-section.collapsed #pinned-list", "#agents-section.collapsed #agents-list", "#projects-section.collapsed #project-list", "#mobile-section.collapsed #mobile-body", "#chats-header.collapsed:not(.hidden-by-sidebar-mode)+#chat-list"]) {
      expect(css).toContain(rule);
    }
  });

  it("the Pinned section is called Pinned Apps, and the sidebar has no chat search box", () => {
    expect(html).toContain("Pinned Apps");
    expect(html).not.toContain('id="chat-search-bar"');
    expect(html).not.toContain("Search chats");
  });
});
