// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * Attaching a file again with the + button, after it was removed or sent. A
 * browser fires no change event when the picked files are the ones the input
 * already holds, so an input left full made the second pick do nothing. Runs
 * the real chat-uploads.js and both chats' real send paths behind the file
 * inputs, + buttons and handlers copied out of public/app.html; only the
 * operating system's file dialog is a stand-in.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(join(here, "../public", f), "utf8");
// As page scripts: their top-level `let`s and functions are shared, as on the page.
const page = (code: string) => runInThisContext(code);
const g = globalThis as unknown as Record<string, any>;
const W = window as unknown as Record<string, any>;

const html = read("app.html");
/** The opening tag app.html gives the element with this id. */
function tagOf(id: string): string {
  const tag = html.match(new RegExp(`<(?:input|button) id="${id}"[^>]*>`))?.[0];
  if (!tag) throw new Error(`public/app.html has no input or button "${id}"`);
  return tag;
}

/** Runs the element's inline handler, as written in app.html, on the event. */
function wireInline(el: HTMLElement, type: "click" | "change") {
  const code = el.getAttribute(`on${type}`);
  if (!code) throw new Error(`${el.id} has no on${type}`);
  el.removeAttribute(`on${type}`);
  el.addEventListener(type, page(`(function (event) { ${code} })`));
}

let choice: File[];
let dialogs: number;

/** The file dialog: opens on a click, and says nothing when the files picked are the ones held. */
function wireDialog(input: HTMLInputElement) {
  input.addEventListener("click", () => {
    dialogs++;
    const held = Array.from(input.files ?? []);
    if (held.length === choice.length && held.every((f, i) => f === choice[i])) return;
    input.files = choice.slice() as unknown as FileList;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const CHATS = [
  { chat: "main chat", key: "main", input: "file-input", plus: "plus-btn", previews: "upload-previews", send: () => g.sendMessage() },
  { chat: "app-builder chat", key: "ide", input: "ide-file-input", plus: "ide-plus-btn", previews: "ide-upload-previews", send: () => g.sendIdeChatMessage() },
];

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

beforeAll(() => {
  document.body.innerHTML = [
    '<div id="messages"></div><textarea id="msg-input"></textarea><button id="send-btn"></button><button id="stop-btn"></button><div id="upload-previews"></div>',
    '<div id="ide-chat-messages"></div><textarea id="ide-chat-input"></textarea><div id="ide-upload-previews"></div>',
    ...CHATS.map((c) => `${tagOf(c.input)}${tagOf(c.plus)}+</button>`),
  ].join("");
  page("let activeChat = null; let chats = []; let pendingUploads = []; let userScrolledUp = false; let chatWs = null; let ttsSentenceBuffer = ''; const API = ''; const AUTH_TOKEN = 't';");
  Object.assign(g, {
    saveChats: () => {}, renderSidebar: () => {}, stopSpeaking: () => {}, detectMood: () => {}, updateContextBar: () => {}, flushTTS: () => {},
    renderMessages: () => {}, broadcastChatUserMessage: () => {}, thinkingHTML: () => "", esc: (s: string) => s, _findStreamingBodyEl: () => null,
    addMessageEl: () => { const row = document.createElement("div"); row.innerHTML = '<div class="msg-body"></div>'; return row; },
    apiFetch: async () => ({ json: async () => ({ files: [{ url: "/uploads/notes.txt" }] }) }),
    ChatStreamStore: {
      isStreaming: () => false, startTurn: () => {}, endTurn: () => {}, get: () => null, bumpActivity: () => {}, isSupersededFrame: () => false,
      setSidebarActive: () => {}, promoteLiveToMessages: () => null, subscribe: () => () => {}, subscribeAll: () => () => {},
    },
  });
  for (const f of ["chat-uploads.js", "chat-message-echo.js", "chat-ws-handler.js", "chat-send-ws.js", "chat-send-http.js", "chat-send.js", "apps-ide.js", "apps-ide-messaging.js"]) {
    page(read(`js/${f}`));
  }
  // What the app-builder chat hands on once its box is emptied is not under test.
  Object.assign(g, { ideAddMessage: () => {}, ideSendToAgent: () => {} });
  for (const c of CHATS) {
    wireInline(el(c.plus), "click");
    wireInline(el(c.input), "change");
    wireDialog(el<HTMLInputElement>(c.input));
  }
});

beforeEach(() => {
  g.__ws = { readyState: 1, send: () => {} };
  page("chatWs = globalThis.__ws; chats.length = 0; chats.push({ id: 'c1', title: 'c1', messages: [] }); activeChat = chats[0];");
  W.chatWsLastPong = Date.now();
  dialogs = 0;
  choice = [new File(["hello"], "notes.txt", { type: "text/plain" })];
  for (const c of CHATS) {
    W.__uploadContexts[c.key].setState([]);
    g.renderUploadPreviews(c.key);
    el<HTMLInputElement>(c.input).value = "";
  }
});

describe.each(CHATS)("the + button in the $chat", (c) => {
  const attached = () => (W.__uploadContexts[c.key].getState() as Array<{ name: string }>).map((f) => f.name);
  const pick = () => el(c.plus).click();

  it("attaches the same file again after it was removed", () => {
    pick();
    expect(attached()).toEqual(["notes.txt"]);
    g.removeUpload(0, c.key);
    expect(attached()).toEqual([]);
    pick();
    expect(dialogs).toBe(2);
    expect(attached()).toEqual(["notes.txt"]);
    expect(el(c.previews).textContent).toContain("notes.txt");
  });

  it("attaches the same file again after it was sent", async () => {
    pick();
    expect(attached()).toEqual(["notes.txt"]);
    await c.send();
    expect(attached()).toEqual([]);
    pick();
    expect(dialogs).toBe(2);
    expect(attached()).toEqual(["notes.txt"]);
  });

  it("leaves the input holding its files once they are attached, for an upload that reads them back", () => {
    pick();
    expect(attached()).toEqual(["notes.txt"]);
    expect(Array.from(el<HTMLInputElement>(c.input).files ?? []).map((f) => f.name)).toEqual(["notes.txt"]);
  });

  it("takes files set on the input without the dialog, and still holds them", () => {
    const input = el<HTMLInputElement>(c.input);
    input.files = choice.slice() as unknown as FileList;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    expect(attached()).toEqual(["notes.txt"]);
    expect(input.files).toHaveLength(1);
  });
});
