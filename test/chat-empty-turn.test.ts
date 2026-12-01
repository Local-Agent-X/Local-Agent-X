// @vitest-environment happy-dom
//
// A turn that ends with nothing to keep: a message in a room, which no main
// agent answers (the room's agents post rows of their own, src/rooms/). The
// send path found nothing to promote and returned, so the empty live bubble
// stayed on screen cycling its thinking phrases ("Trust no one…") after the
// turn had ended. Drives the real public/js/chat-send-ws.js.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const SESSION = "chat-room-empty";

function send(promoted: unknown): { finish: () => void; renders: () => number } {
  const g = globalThis as unknown as Record<string, unknown>;
  let onDone: ((entry: { status: string }) => void) | null = null;
  let renders = 0;
  g.chatWs = { send: () => {} };
  g.ChatStreamStore = {
    subscribe: (_id: string, fn: (entry: { status: string }) => void) => { onDone = fn; return () => {}; },
    promoteLiveToMessages: () => promoted,
  };
  g.activeChat = { id: SESSION, messages: [] };
  g.renderMessages = () => { renders++; };
  g.finalizeLiveMessageInPlace = () => true;
  for (const name of ["saveChats", "renderSidebar", "updateContextBar", "flushTTS"]) g[name] = () => {};
  const src = readFileSync(join(here, "../public/js/chat-send-ws.js"), "utf8");
  const api = new Function(`${src}; return { _sendMessageWs };`)() as { _sendMessageWs: (ctx: unknown) => void };
  api._sendMessageWs({ streamSessionId: SESSION, streamChat: g.activeChat, finalText: "@Bob hi", msgAttachments: [] });
  return { finish: () => onDone!({ status: "done" }), renders: () => renders };
}

beforeEach(() => {
  document.body.innerHTML = '<div id="messages"><div class="msg user">@Bob hi</div><div class="msg assistant" data-live="1">Trust no one…</div></div><button id="send-btn"></button>';
});

describe("a turn that ends with nothing to keep", () => {
  it("takes its empty live bubble off the screen", () => {
    const turn = send(null);
    turn.finish();
    expect(turn.renders()).toBe(1);
  });

  it("repaints nothing when no live bubble is left (a replayed done)", () => {
    document.querySelector('[data-live="1"]')!.remove();
    const turn = send(null);
    turn.finish();
    expect(turn.renders()).toBe(0);
  });
});
