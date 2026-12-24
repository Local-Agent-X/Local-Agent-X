// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * Regenerate and Edit & resend on a message that carries files: the real
 * public/js/chat-retract-actions.js with the real uploads (chat-uploads.js),
 * chat box composer (chat-input-history/boot.js) and send path (chat-send*.js),
 * over a recording socket and a stand-in /api/retract. What is asserted is the
 * frame that leaves for the server and what the message box shows.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
// As page scripts: their top-level `let`s and functions are shared, as on the page.
const page = (code: string) => runInThisContext(code);
const load = (f: string) => page(readFileSync(join(here, "../public/js", f), "utf8"));

type FileRow = { name: string; size: number; type: string; isImage: boolean; url: string | null; dataUrl: string | null; localPath: string | null };
type Row = { role: string; content: string; attachments?: Array<Partial<FileRow>> | null; images?: Array<{ name: string; url: string }> };
const g = globalThis as unknown as Record<string, any>;
const W = window as unknown as Record<string, any>;

const PHOTO: FileRow = { name: "cat.png", size: 12, type: "image/png", isImage: true, url: "/uploads/cat.png", dataUrl: "data:image/png;base64,AAAA", localPath: null };
const PDF: FileRow = { name: "tax (2025).pdf", size: 900, type: "application/pdf", isImage: false, url: null, dataUrl: null, localPath: "C:\\docs\\tax (2025).pdf" };
const PDF_LIST = "Attached files:\n- tax (2025).pdf (900 bytes)\n\n";

let frames: Array<Record<string, any>>;
let retracts: unknown[];
let ack: { ok: boolean; reason?: string };
let streaming: boolean;
let input: HTMLTextAreaElement;

const rows = () => page("activeChat.messages") as Row[];
const waiting = () => page("pendingUploads") as FileRow[];
const sent = () => frames.filter((f) => f.type === "chat");
const toast = () => document.getElementById("control-error-toast")?.textContent ?? "";
const previews = () => document.getElementById("upload-previews")!;

/** Opens a chat whose last turn is `user` and its answer. */
function openChat(user: Row) {
  g.__next = { id: "c1", title: "c1", messages: [{ role: "user", content: "first" }, { role: "assistant", content: "ok" }, user, { role: "assistant", content: "wrong" }] };
  page("chats.length = 0; chats.push(globalThis.__next); activeChat = globalThis.__next;");
  W.laxComposer.syncScope();
}

beforeAll(async () => {
  document.body.innerHTML = '<textarea id="msg-input"></textarea><div id="messages"></div><button id="send-btn"></button><button id="stop-btn"></button><div id="upload-previews"></div>';
  input = document.getElementById("msg-input") as HTMLTextAreaElement;
  page("let activeChat = null; let chats = []; let pendingUploads = []; let userScrolledUp = false; let chatWs = null; let ttsSentenceBuffer = ''; const API = ''; const AUTH_TOKEN = 't';");
  Object.assign(g, {
    saveChats: () => {}, renderSidebar: () => {}, stopSpeaking: () => {}, detectMood: () => {}, updateContextBar: () => {}, flushTTS: () => {},
    renderMessages: () => {}, finalizeLiveMessageInPlace: () => true, broadcastChatUserMessage: () => {}, thinkingHTML: () => "",
    esc: (s: string) => s, _findStreamingBodyEl: () => null,
    addMessageEl: () => { const el = document.createElement("div"); el.innerHTML = '<div class="msg-body"></div>'; return el; },
    apiPost: async (url: string, body: unknown) => { retracts.push([url, body]); return ack; },
    ChatStreamStore: {
      isStreaming: () => streaming, startTurn: () => {}, endTurn: () => {}, get: () => null, bumpActivity: () => {},
      isSupersededFrame: () => false, setSidebarActive: () => {}, promoteLiveToMessages: () => null,
      subscribe: () => () => {}, subscribeAll: () => () => {},
    },
  });
  for (const f of ["chat-uploads.js", "chat-message-echo.js", "chat-ws-handler.js", "chat-send-ws.js", "chat-send-http.js", "chat-send.js", "chat-retract-actions.js"]) load(f);
  await import("../public/js/chat-input-history/boot.js");
});

beforeEach(() => {
  frames = []; retracts = []; ack = { ok: true }; streaming = false;
  g.__ws = { readyState: 1, send: (s: string) => { frames.push(JSON.parse(s)); } };
  page("chatWs = globalThis.__ws;");
  W.chatWsLastPong = Date.now();
  page("chats.length = 0; activeChat = null;");
  W.laxComposer.syncScope();
  input.value = "";
  W.__uploadContexts.main.setState([]);
  g.renderUploadPreviews("main");
  document.getElementById("control-error-toast")?.remove();
});

/** Regenerate does not wait for the send it starts; let that send leave. */
async function regenerate() {
  await W.regenerateLastTurn();
  await new Promise((r) => setTimeout(r, 0));
}

describe("Regenerate", () => {
  it("sends the same text with the same picture", async () => {
    openChat({ role: "user", content: "what is this", attachments: [PHOTO] });
    await regenerate();
    expect(retracts).toEqual([["/api/retract", { sessionId: "c1", mode: "turn" }]]);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ message: "what is this", attachments: [PHOTO] });
    expect(input.value).toBe("");
    expect(waiting()).toEqual([]);
    expect(previews().innerHTML).toBe("");
  });

  it("sends a picture that had no words again", async () => {
    openChat({ role: "user", content: "", attachments: [PHOTO] });
    await regenerate();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ message: "", attachments: [PHOTO] });
    expect(rows().filter((r) => r.role === "user").map((r) => r.attachments ?? null)).toEqual([null, [PHOTO]]);
  });

  it("sends a file again and lists it once", async () => {
    openChat({ role: "user", content: `${PDF_LIST}sum it up`, attachments: [PDF] });
    await regenerate();
    expect(sent()[0]).toMatchObject({ message: `${PDF_LIST}sum it up`, attachments: [PDF] });
  });

  it("sends the picture of a message read back from the server", async () => {
    openChat({ role: "user", content: "", images: [{ name: "cat.png", url: "/uploads/cat.png" }] });
    await regenerate();
    expect(sent()[0].attachments).toMatchObject([{ name: "cat.png", isImage: true, url: "/uploads/cat.png" }]);
  });

  it("leaves the turn alone and says why when a file can no longer be sent", async () => {
    for (const row of [
      // The page's cache keeps no path of a file on this computer.
      { role: "user", content: `${PDF_LIST}sum it up`, attachments: [{ name: PDF.name, size: 900, type: PDF.type, isImage: false }] },
      // The server keeps the file's name in the text and nothing else.
      { role: "user", content: `${PDF_LIST}sum it up` },
      { role: "user", content: `${PDF_LIST}compare`, images: [{ name: "cat.png", url: "/uploads/cat.png" }] },
      // A picture whose upload never finished, after a reload.
      { role: "user", content: "", attachments: [{ name: PDF.name, size: 12, type: "image/png", isImage: true }] },
    ] as Row[]) {
      document.getElementById("control-error-toast")?.remove();
      openChat(row);
      await regenerate();
      expect(retracts).toEqual([]);
      expect(sent()).toEqual([]);
      expect(rows()).toHaveLength(4);
      expect(toast()).toContain(PDF.name);
    }
  });

  it("keeps files waiting in the box out of the message, and in the box", async () => {
    openChat({ role: "user", content: "what is this", attachments: [PHOTO] });
    const next = { ...PDF, name: "next.pdf" };
    W.__uploadContexts.main.setState([next]);
    await regenerate();
    expect(sent()[0].attachments).toEqual([PHOTO]);
    expect(waiting()).toEqual([next]);
    expect(previews().textContent).toContain("next.pdf");
  });

  it("sends a message without files as before", async () => {
    openChat({ role: "user", content: "compute 2+2", attachments: null });
    await regenerate();
    expect(sent()).toHaveLength(1);
    expect(sent()[0].message).toBe("compute 2+2");
    expect(sent()[0].attachments ?? []).toEqual([]);
  });

  it("changes nothing when the server refuses, or while a turn runs", async () => {
    openChat({ role: "user", content: "what is this", attachments: [PHOTO] });
    ack = { ok: false, reason: "turn-active" };
    await regenerate();
    expect(retracts).toHaveLength(1);
    streaming = true;
    await regenerate();
    await W.editResendLastTurn();
    expect(retracts).toHaveLength(1);
    expect(frames).toEqual([]);
    expect(rows()).toHaveLength(4);
    expect(input.value).toBe("");
    expect(waiting()).toEqual([]);
  });
});

describe("Edit & resend", () => {
  it("puts the text and the files back in the box, shown and removable, and sends nothing", async () => {
    openChat({ role: "user", content: `${PDF_LIST}compare these`, attachments: [PHOTO, PDF] });
    await W.editResendLastTurn();
    expect(sent()).toEqual([]);
    expect(rows()).toHaveLength(2);
    expect(input.value).toBe("compare these");
    expect(waiting()).toMatchObject([PHOTO, PDF]);
    expect(previews().querySelector("img")!.getAttribute("src")).toBe(PHOTO.dataUrl);
    expect(previews().textContent).toContain(PDF.name);
    g.removeUpload(0, "main");
    await g.sendMessage();
    expect(sent()[0]).toMatchObject({ message: `${PDF_LIST}compare these`, attachments: [PDF] });
  });

  it("puts back what it can and names the file to attach again", async () => {
    openChat({ role: "user", content: `${PDF_LIST}sum it up` });
    await W.editResendLastTurn();
    expect(rows()).toHaveLength(2);
    expect(input.value).toBe("sum it up");
    expect(toast()).toContain(PDF.name);
  });

  it("keeps a message it could put nothing back from", async () => {
    openChat({ role: "user", content: PDF_LIST });
    await W.editResendLastTurn();
    expect(retracts).toEqual([]);
    expect(rows()).toHaveLength(4);
    expect(toast()).toContain(PDF.name);
  });
});
