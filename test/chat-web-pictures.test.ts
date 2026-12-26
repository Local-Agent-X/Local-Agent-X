// @vitest-environment happy-dom
//
// A reply's picture at a web address (2026-12-25). The page loads pictures
// from this app only, so such a picture was a broken image. md() now writes it
// as a link, and for a link in the open chat web-pictures.js asks the server
// for a saved copy and shows that. The server decides whether the address may
// be fetched at all (src/routes/reply-pictures.test.ts); what is held here is
// that the page asks the right thing at the right time, shows the copy as a
// chat picture, and never fetches from the web itself.
//
// Drives the REAL shared-md.js and web-pictures.js.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");

const ORIGIN = "http://127.0.0.1:7007";
const PICTURE = "https://cdn.shop.example/img/glider.jpg?v=3&w=800";
const COPY = "/images/cards/0a1b2c3d4e5f.jpg";

const chat = { id: "chat-1", messages: [{}, {}] as unknown[] };
const store = { writing: false, listeners: [] as Array<(chatId: string) => void> };
const ChatStreamStore = {
  isStreaming: (id: string) => store.writing && id === chat.id,
  subscribeAll: (cb: (chatId: string) => void) => { store.listeners.push(cb); },
};
const apiPost = vi.fn(async (_path: string, _body: unknown): Promise<unknown> => ({ src: COPY }));
let md: (s: string) => string;

/** Lets the observer, the ask and its answer run. */
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeAll(() => {
  (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(ORIGIN + "/");
  document.body.innerHTML = '<div id="messages"></div><div id="elsewhere"></div>';
  // shared-md.js asks the server for the agent origin at load; no answer here.
  md = new Function(
    "fetch", "apiPost", "activeChat", "ChatStreamStore", "AUTH_TOKEN",
    `${read("shared-escape.js")}\n${read("shared-md.js")}\n${read("web-pictures.js")}\nreturn md;`,
  )(() => new Promise(() => {}), apiPost, chat, ChatStreamStore, "tok") as (s: string) => string;
});

beforeEach(() => {
  document.getElementById("messages")!.innerHTML = "";
  document.getElementById("elsewhere")!.innerHTML = "";
  apiPost.mockClear();
  apiPost.mockImplementation(async () => ({ src: COPY }));
  store.writing = false;
  // Each case is its own chat: what the page remembers is kept per chat.
  chat.id = `chat-${Math.random().toString(36).slice(2)}`;
  chat.messages = [{}, {}];
});

/** Draws a reply in the open chat, as the chat does. */
function reply(text: string, into = "messages"): HTMLElement {
  const body = document.createElement("div");
  body.className = "msg-body";
  body.innerHTML = md(text);
  document.getElementById(into)!.appendChild(body);
  return body;
}

describe("a reply's picture at a web address", () => {
  it("is asked of the server, by chat and by address as written, and shown as the saved copy", async () => {
    const body = reply(`Here it is: ![a glider chair](${PICTURE})`);
    // Until the server answers: a link, and no picture the page would fetch.
    expect(body.querySelectorAll("img")).toHaveLength(0);
    expect(body.querySelector("a.web-picture")!.getAttribute("href")).toBe(PICTURE);
    await settle();
    expect(apiPost.mock.calls).toEqual([["/api/chat/reply-picture", { session: chat.id, url: PICTURE }]]);
    const img = body.querySelector<HTMLImageElement>("img.inline-chat-img")!;
    expect(img.getAttribute("src")).toBe(`${COPY}?token=tok`);
    expect(img.alt).toBe("a glider chair");
    expect(body.querySelector("a.web-picture")).toBeNull();
  });

  it("covers an address written bare", async () => {
    const body = reply(`https://cdn.shop.example/img/glider.jpg`);
    await settle();
    expect(apiPost.mock.calls[0]![1]).toEqual({ session: chat.id, url: "https://cdn.shop.example/img/glider.jpg" });
    expect(body.querySelector("img.inline-chat-img")!.getAttribute("src")).toBe(`${COPY}?token=tok`);
  });

  it("stays a link when the server will not fetch it, and is not asked about again until the chat has grown", async () => {
    apiPost.mockImplementation(async () => { throw new Error("404"); });
    const first = reply(`![x](${PICTURE})`);
    await settle();
    expect(first.querySelector("a.web-picture")!.getAttribute("href")).toBe(PICTURE);
    expect(first.querySelectorAll("img")).toHaveLength(0);
    reply(`![x](${PICTURE})`);
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(1);
    chat.messages.push({}, {});
    reply(`![x](${PICTURE})`);
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(2);
  });

  it("takes only a served /images address for an answer", async () => {
    apiPost.mockImplementation(async () => ({ src: "https://evil.example/p.png" }));
    const body = reply(`![x](${PICTURE})`);
    await settle();
    expect(body.querySelectorAll("img")).toHaveLength(0);
  });

  it("is drawn again without asking once its copy is known", async () => {
    reply(`![x](${PICTURE})`);
    await settle();
    const again = reply(`![x](${PICTURE})`);
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(again.querySelector("img.inline-chat-img")).not.toBeNull();
  });

  it("is one ask for a reply that shows the same picture twice", async () => {
    reply(`![x](${PICTURE}) and again ![y](${PICTURE})`);
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("#messages img.inline-chat-img")).toHaveLength(2);
  });

  it("waits for a reply that is still being written, and asks when it has finished", async () => {
    store.writing = true;
    const body = reply(`![x](${PICTURE})`);
    await settle();
    expect(apiPost).not.toHaveBeenCalled();
    expect(body.querySelector("a.web-picture")).not.toBeNull();
    store.writing = false;
    for (const told of store.listeners) told(chat.id);
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(body.querySelector("img.inline-chat-img")).not.toBeNull();
  });

  it("goes back to the link when the copy will not draw, and stays one", async () => {
    const body = reply(`![a glider chair](${PICTURE})`);
    await settle();
    body.querySelector("img")!.dispatchEvent(new Event("error"));
    await settle();
    expect(body.querySelectorAll("img")).toHaveLength(0);
    expect(body.querySelector("a.web-picture")!.textContent).toBe("a glider chair");
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("is left a link anywhere but the open chat", async () => {
    const body = reply(`![x](${PICTURE})`, "elsewhere");
    await settle();
    expect(apiPost).not.toHaveBeenCalled();
    expect(body.querySelector("a.web-picture")).not.toBeNull();
  });
});
