// Clicking an Agent X toast about a chat (a reply finished, a worker reported,
// an inbox item needs the user) brought the window forward but left whatever
// chat was open. The desktop app now sends `focus-chat` with the chat's id
// (desktop/src/hotkey-notifications.ts showChatNotification), and
// shared-desktop.js opens that chat. Drives the REAL source file.
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../public/js/shared-desktop.js"), "utf8");

function load(activeChatId: string | null) {
  let onFocusChat: ((target: unknown) => void) | null = null;
  const selectChat = vi.fn();
  const window = {
    selectChat,
    desktop: {
      onServerCrash: () => {},
      onDesktopBuildStale: () => {},
      onFocusChat: (cb: (target: unknown) => void) => { onFocusChat = cb; },
    },
  };
  const activeChat = activeChatId ? { id: activeChatId } : null;
  new Function("window", "activeChat", "document", source)(window, activeChat, { dispatchEvent: () => {} });
  if (!onFocusChat) throw new Error("shared-desktop.js did not listen for focus-chat");
  return { click: onFocusChat as (target: unknown) => void, selectChat };
}

describe("a click on a chat's toast", () => {
  it("opens that chat", () => {
    const h = load("chat-a");
    h.click({ sessionId: "chat-b" });
    expect(h.selectChat).toHaveBeenCalledWith("chat-b");
  });

  it("leaves the chat alone when it is already the open one", () => {
    const h = load("chat-b");
    h.click({ sessionId: "chat-b" });
    expect(h.selectChat).not.toHaveBeenCalled();
  });

  it("does nothing without a chat id", () => {
    const h = load("chat-a");
    h.click({});
    h.click(null);
    expect(h.selectChat).not.toHaveBeenCalled();
  });
});
