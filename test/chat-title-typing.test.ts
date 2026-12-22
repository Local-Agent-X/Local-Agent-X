// The sidebar never shows a new chat's first words as its name: the row holds
// "New Chat" while the model writes the name, then the name is typed in
// (public/js/chat-title-typing.js, told by the server's `chat_title` frame).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../public/js/chat-title-typing.js"), "utf8");

interface Chat { id: string; title: string; mode?: string }
interface Row { dataset: { titleOf: string }; textContent: string }

/** The script, run over a sidebar of one row per chat that redraws like the real one. */
function sidebar(chats: Chat[], reducedMotion = false) {
  const rows: Row[] = [];
  const saveChats = vi.fn();
  const api: Record<string, (...a: never[]) => unknown> = {};
  const renderSidebar = vi.fn(() => {
    rows.length = 0;
    for (const c of chats) {
      const html = (api.chatTitleHtml as (c: Chat) => string)(c);
      rows.push({ dataset: { titleOf: c.id }, textContent: html.replace(/<[^>]+>/g, "") });
    }
  });
  const document = { querySelectorAll: () => rows };
  const window = { matchMedia: () => ({ matches: reducedMotion }) };
  const esc = (s: string) => s;
  const chatModeOf = (c: Chat) => (c.mode === "code" ? "code" : "chat");
  // eslint-disable-next-line no-new-func
  Object.assign(api, new Function("chats", "saveChats", "renderSidebar", "document", "window", "esc", "chatModeOf",
    `${src}; return { chatTitleHtml, chatTitleSettled, markChatTitlePending, isChatTitlePending, handleChatTitle };`,
  )(chats, saveChats, renderSidebar, document, window, esc, chatModeOf));
  renderSidebar();
  return {
    rows, saveChats,
    shown: (id: string) => rows.find((r) => r.dataset.titleOf === id)?.textContent,
    html: (c: Chat) => (api.chatTitleHtml as (c: Chat) => string)(c),
    settled: (c: Chat) => (api.chatTitleSettled as (c: Chat) => string)(c),
    pending: (id: string) => { (api.markChatTitlePending as (id: string) => void)(id); renderSidebar(); },
    frame: (sessionId: string, title: string | null) => (api.handleChatTitle as (m: object) => void)({ type: "chat_title", sessionId, title }),
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a new chat's name in the sidebar", () => {
  it("holds the row at New Chat from the send until the name arrives, then types the name in", () => {
    const chat = { id: "c1", title: "I want a video ot trump and china president fighti..." };
    const side = sidebar([chat]);
    side.pending("c1"); // chat-send.js, as the first message is sent
    expect(side.shown("c1")).toBe("New Chat");
    expect(side.html(chat)).toContain('class="title-pending"');
    expect(side.settled(chat)).toBe("New Chat");

    side.frame("c1", null); // the server: a name is being written
    expect(side.shown("c1")).toBe("New Chat");

    side.frame("c1", "Trump vs Xi Dragon Ball Z video");
    expect(chat.title).toBe("Trump vs Xi Dragon Ball Z video");
    expect(side.saveChats).toHaveBeenCalled();
    const seen = [side.shown("c1")];
    for (let i = 0; i < 80; i++) { vi.advanceTimersByTime(28); seen.push(side.shown("c1")); }
    // Never the first words of the message; every step a longer start of the name.
    expect(seen.every((s) => "Trump vs Xi Dragon Ball Z video".startsWith(s ?? "?"))).toBe(true);
    expect(seen[0]).toBe("");
    expect(seen.filter((s, i) => i > 0 && s !== seen[i - 1]).length).toBeGreaterThan(10);
    expect(seen.at(-1)).toBe("Trump vs Xi Dragon Ball Z video");
    expect(side.html(chat)).not.toContain("class=");
  });

  it("a window that did not send the message holds the row back on the server's word", () => {
    const side = sidebar([{ id: "c1", title: "hey can you take a look at this" }]);
    side.frame("c1", null);
    expect(side.shown("c1")).toBe("New Chat");
    side.frame("c1", "Invoice total off by $40");
    vi.advanceTimersByTime(3000);
    expect(side.shown("c1")).toBe("Invoice total off by $40");
  });

  it("a code session with no name yet reads New code session", () => {
    const side = sidebar([{ id: "c1", title: "fix the login page", mode: "code" }]);
    side.pending("c1");
    expect(side.shown("c1")).toBe("New code session");
  });

  it("types in the title the server kept when the model gave no name", () => {
    const chat = { id: "c1", title: "yo" };
    const side = sidebar([chat]);
    side.pending("c1");
    side.frame("c1", "yo");
    vi.advanceTimersByTime(3000);
    expect(side.shown("c1")).toBe("yo");
    expect(side.html(chat)).not.toContain("class=");
  });

  it("stops waiting for a name that never arrives", () => {
    const side = sidebar([{ id: "c1", title: "fix the login page" }]);
    side.pending("c1");
    vi.advanceTimersByTime(11_000);
    expect(side.shown("c1")).toBe("New Chat");
    vi.advanceTimersByTime(2_000);
    expect(side.shown("c1")).toBe("fix the login page");
  });

  it("redraws without typing when the row already shows the title, or motion is reduced", () => {
    const same = sidebar([{ id: "c1", title: "Telegram: Peter" }]);
    same.frame("c1", "Telegram: Peter");
    expect(same.shown("c1")).toBe("Telegram: Peter");

    const still = sidebar([{ id: "c1", title: "fix the login page" }], true);
    still.pending("c1");
    still.frame("c1", "Login page fix");
    expect(still.shown("c1")).toBe("Login page fix");
  });

  it("keeps the local title when the server's is empty, and ignores a chat it does not list", () => {
    const chat = { id: "c1", title: "photo.png" };
    const side = sidebar([chat]);
    side.pending("c1");
    side.frame("c1", "");
    expect(chat.title).toBe("photo.png");
    expect(side.shown("c1")).toBe("photo.png");
    side.frame("elsewhere", "Some other chat");
    expect(side.shown("c1")).toBe("photo.png");
  });
});
