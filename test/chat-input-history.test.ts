// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * Up/Down in the chat box recalls this chat's sent messages, like a terminal
 * (chat-input-history.js). Up never replaces a draft, arrows still move the
 * cursor inside a multi-line message, and the slash popup keeps its arrows.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const load = (file: string) =>
  // eslint-disable-next-line no-new-func
  new Function(readFileSync(join(here, "../public/js", file), "utf8"))();

type Msg = { role: string; content: unknown };
const w = window as unknown as { activeChat: { id: string; messages: Msg[] } | null; apiFetch: () => Promise<unknown> };

let input: HTMLTextAreaElement;

beforeAll(async () => {
  document.body.innerHTML = '<textarea id="msg-input"></textarea>';
  w.apiFetch = async () => ({ ok: true, json: async () => ({ protocols: [{ name: "senior-engineer", description: "x", category: "Developer" }] }) });
  // Same order as app.html: the slash popup's listener first.
  load("chat-slash-popup.js");
  load("chat-input-history.js");
  await new Promise((r) => setTimeout(r, 0));
  input = document.getElementById("msg-input") as HTMLTextAreaElement;
});

function chat(id: string, sent: string[]): void {
  const messages: Msg[] = [];
  for (const text of sent) {
    messages.push({ role: "user", content: text });
    messages.push({ role: "assistant", content: "ok" });
  }
  w.activeChat = { id, messages };
}

function setBox(text: string, caret = text.length): void {
  input.value = text;
  input.setSelectionRange(caret, caret);
}

function press(key: string): boolean {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  input.dispatchEvent(e);
  return e.defaultPrevented;
}

beforeEach(() => {
  setBox("");
  press("Escape");
});

describe("chat box history", () => {
  it("Up in an empty box brings back the last sent message, then older ones", () => {
    chat("c1", ["first", "second", "third"]);
    press("ArrowUp");
    expect(input.value).toBe("third");
    press("ArrowUp");
    expect(input.value).toBe("second");
    press("ArrowUp");
    expect(input.value).toBe("first");
  });

  it("stops at the oldest and lets Up fall through there", () => {
    chat("c1", ["only"]);
    press("ArrowUp");
    expect(input.value).toBe("only");
    expect(press("ArrowUp")).toBe(false);
    expect(input.value).toBe("only");
  });

  it("Down comes forward again, and past the newest empties the box", () => {
    chat("c1", ["first", "second"]);
    press("ArrowUp");
    press("ArrowUp");
    press("ArrowDown");
    expect(input.value).toBe("second");
    press("ArrowDown");
    expect(input.value).toBe("");
    expect(press("ArrowDown")).toBe(false);
  });

  it("never replaces a draft", () => {
    chat("c1", ["sent before"]);
    setBox("half typed");
    expect(press("ArrowUp")).toBe(false);
    expect(input.value).toBe("half typed");
  });

  it("does nothing in a chat with no sent messages", () => {
    chat("c1", []);
    expect(press("ArrowUp")).toBe(false);
    expect(input.value).toBe("");
  });

  it("editing a recalled message ends browsing, so Up won't overwrite the edit", () => {
    chat("c1", ["first", "second"]);
    press("ArrowUp");
    setBox("second, edited");
    expect(press("ArrowUp")).toBe(false);
    expect(input.value).toBe("second, edited");
  });

  it("inside a recalled multi-line message the arrows move between its lines", () => {
    chat("c1", ["older", "line one\nline two"]);
    press("ArrowUp");
    expect(input.value).toBe("line one\nline two");
    // Caret sits at the end (line two): Up moves the cursor, not the history.
    expect(press("ArrowUp")).toBe(false);
    expect(input.value).toBe("line one\nline two");
    // From the first line, Up steps back.
    input.setSelectionRange(2, 2);
    press("ArrowUp");
    expect(input.value).toBe("older");
    // Down from "older" (a single line) comes forward; from line one of the
    // multi-line message Down moves the cursor instead.
    press("ArrowDown");
    expect(input.value).toBe("line one\nline two");
    input.setSelectionRange(2, 2);
    expect(press("ArrowDown")).toBe(false);
  });

  it("each chat has its own history, and switching chats ends browsing", () => {
    chat("c1", ["from chat one"]);
    press("ArrowUp");
    expect(input.value).toBe("from chat one");
    chat("c2", ["from chat two"]);
    // Box still shows chat one's text: that's a draft in chat two now.
    expect(press("ArrowUp")).toBe(false);
    setBox("");
    press("ArrowUp");
    expect(input.value).toBe("from chat two");
  });

  it("strips the attached-files prefix and skips repeats", () => {
    w.activeChat = {
      id: "c1",
      messages: [
        { role: "user", content: "same" },
        { role: "user", content: "same" },
        { role: "user", content: "Attached files:\n- a.pdf (10 bytes)\n\nsee attached" },
        { role: "user", content: [{ type: "image" }] },
      ],
    };
    press("ArrowUp");
    expect(input.value).toBe("see attached");
    press("ArrowUp");
    expect(input.value).toBe("same");
    expect(press("ArrowUp")).toBe(false);
  });

  it("leaves modified arrows alone", () => {
    chat("c1", ["sent"]);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", shiftKey: true, bubbles: true, cancelable: true }));
    expect(input.value).toBe("");
  });

  it("while the slash popup is open the arrows drive the popup, not the history", () => {
    chat("c1", ["sent"]);
    setBox("/sen");
    input.dispatchEvent(new Event("input"));
    const popup = document.querySelector(".slash-popup-item");
    expect(popup).not.toBeNull();
    press("ArrowUp");
    expect(input.value).toBe("/sen");
  });
});
