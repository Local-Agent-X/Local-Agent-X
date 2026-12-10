// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * laxAskText (public/js/lax-ask-text.js) replaces window.prompt(), which the
 * desktop app (Electron 20+) turns off. These tests make prompt() return null
 * as Electron does, and check the dialog and the buttons that now use it.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p: string) => readFileSync(join(here, "../public/js", p), "utf8");
const w = window as unknown as { laxAskText: (m: string, d?: string) => Promise<string | null> };

const flush = () => new Promise((r) => setTimeout(r, 0));
const input = () => document.querySelector(".lax-ask-input") as HTMLInputElement;
const key = (k: string) => input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));

beforeAll(() => {
  window.prompt = () => null; // Electron 20+
  // eslint-disable-next-line no-new-func
  new Function(src("lax-ask-text.js"))();
});

beforeEach(() => { document.body.innerHTML = ""; });

describe("laxAskText", () => {
  it("shows the message and the default, and resolves with the text on OK", async () => {
    const p = w.laxAskText("Rename chat:", "Old title");
    expect(document.querySelector(".lax-ask-overlay")?.textContent).toContain("Rename chat:");
    expect(input().value).toBe("Old title");
    input().value = "New title";
    (document.querySelector(".lax-ask-ok") as HTMLButtonElement).click();
    expect(await p).toBe("New title");
    expect(document.querySelector(".lax-ask-overlay")).toBeNull();
  });

  it("resolves on Enter, and with null on Escape, Cancel or a click outside", async () => {
    let p = w.laxAskText("Name:");
    input().value = "typed";
    key("Enter");
    expect(await p).toBe("typed");

    p = w.laxAskText("Name:", "x");
    key("Escape");
    expect(await p).toBeNull();

    p = w.laxAskText("Name:", "x");
    (document.querySelector(".lax-ask-cancel") as HTMLButtonElement).click();
    expect(await p).toBeNull();

    p = w.laxAskText("Name:", "x");
    (document.querySelector(".lax-ask-overlay") as HTMLElement).click();
    expect(await p).toBeNull();
    expect(document.querySelector(".lax-ask-overlay")).toBeNull();
  });

  it("shows HTML in the message as text", async () => {
    const p = w.laxAskText('<img src=x onerror="alert(1)">', '<b>x</b>');
    expect(document.querySelector("img")).toBeNull();
    expect(input().value).toBe("<b>x</b>");
    key("Escape");
    await p;
  });
});

describe("buttons that used window.prompt", () => {
  it("no longer call prompt() in the files this PR changes", () => {
    for (const f of ["app-sidebar-actions.js", "protocols.js", "chat-voice-modal-manage.js", "agents/agent-page.js"]) {
      expect(src(f)).not.toMatch(/(^|[^\w.$])(window\.)?prompt\s*\(/m);
    }
  });

  it("Rename chat saves the new title (app-sidebar-actions.js)", async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    let saved = 0, rendered = 0;
    const patched: string[] = [];
    g.chats = [{ id: "c1", title: "Old" }];
    g.saveChats = () => { saved++; };
    g.renderSidebar = () => { rendered++; };
    g.apiFetch = async (url: string) => { patched.push(url); return { ok: true }; };
    g.laxAskText = w.laxAskText;
    // Evaluate just renameChat with the globals above in scope.
    const body = src("app-sidebar-actions.js").match(/async function renameChat[\s\S]*?\r?\n}\r?\n/)![0];
    // eslint-disable-next-line no-new-func
    const renameChat = new Function("chats", "saveChats", "renderSidebar", "apiFetch", "laxAskText", `${body}; return renameChat;`)(
      g.chats, g.saveChats, g.renderSidebar, g.apiFetch, g.laxAskText,
    ) as (id: string, e: { stopPropagation: () => void }) => Promise<void>;

    const done = renameChat("c1", { stopPropagation() {} });
    await flush();
    input().value = "  Greg0215 chat  ";
    key("Enter");
    await done;
    expect((g.chats as { title: string }[])[0].title).toBe("Greg0215 chat");
    expect(saved).toBe(1);
    expect(rendered).toBe(1);
    expect(patched).toEqual(["/api/sessions/c1"]);
  });
});
