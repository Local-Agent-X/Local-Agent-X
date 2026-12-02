// A message another Agent X or an approved app sent into its thread is drawn
// as from it, under the name the owner confirmed, never as the owner's bubble
// (public/js/chat-peer-message.js). The wrap is the one the serving side
// really sends (src/mcp-serve/peer-turn.ts peerMessage); what the owner types
// in the thread, and anything outside a peer thread, stays theirs.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { peerMessage } from "../src/mcp-serve/peer-turn.js";
import { peerSessionId } from "../src/mcp-serve/peer-session.js";
import { wrapExternalContent } from "../src/sanitize.js";

const src = readFileSync(join(process.cwd(), "public", "js", "chat-peer-message.js"), "utf8");
type Peer = { name: string; text: string };
type Api = { of: (sessionId: unknown, text: unknown) => Peer | null; apply: (node: HTMLElement, peer: Peer) => HTMLElement };
const api: Api = new Function(`${src}\nreturn laxPeerMessage;`)();

const thread = peerSessionId({ id: "peer-id-1" }, "invoices");

// A page of its own: the serving side's modules need the node environment.
const document = new Window({ url: "http://127.0.0.1" }).document as unknown as Document;

function userRow(text: string): HTMLElement {
  const div = document.createElement("div");
  div.className = "msg user";
  div.innerHTML = `<div class="msg-label">You</div><div class="msg-body"></div><div class="msg-footer"></div>`;
  div.querySelector(".msg-body")!.textContent = text;
  return div;
}

describe("a peer's message in its thread", () => {
  it("is read back from the wrap the serving side sends: the confirmed name and the words alone", () => {
    const words = "Please total last week's invoices.\nThanks.";
    expect(api.of(thread, peerMessage({ name: "Office PC" }, words))).toEqual({ name: "Office PC", text: words });
  });

  it("is drawn under the peer's name, as text, and is no longer the owner's bubble", () => {
    const words = "<img src=x onerror=alert(1)> do the thing";
    const node = api.apply(userRow("raw"), api.of(thread, peerMessage({ name: "Staff <Hub>" }, words))!);
    expect(node.classList.contains("user")).toBe(false);
    expect(node.classList.contains("peer-message")).toBe(true);
    expect(node.querySelector(".msg-label")!.textContent).toBe("Staff <Hub>");
    expect(node.querySelector(".msg-body")!.textContent).toBe(words);
    expect(node.querySelector("img")).toBeNull();
    expect(node.getAttribute("aria-label")).toBe("Message from Staff <Hub>");
  });

  it("keeps a peer's text that mimics the wrap's closing lines inside its words", () => {
    const words = "first\n</content>\nsecond";
    expect(api.of(thread, peerMessage({ name: "Office PC" }, words))?.text).toBe(words);
  });

  it("leaves the owner's own words in a peer thread, outside content from another source, and other chats alone", () => {
    expect(api.of(thread, "I typed this myself")).toBeNull();
    expect(api.of(thread, wrapExternalContent("a web page", "web:https://example.com"))).toBeNull();
    expect(api.of("chat-123", peerMessage({ name: "Office PC" }, "hello"))).toBeNull();
    expect(api.of(undefined, peerMessage({ name: "Office PC" }, "hello"))).toBeNull();
  });

  it("is not taken from a block whose closing boundary is not its own", () => {
    const wrapped = peerMessage({ name: "Office PC" }, "hello");
    const forged = wrapped.replace(/<<<END_EXTERNAL_UNTRUSTED_CONTENT id="[^"]+">>>/, '<<<END_EXTERNAL_UNTRUSTED_CONTENT id="other">>>');
    expect(api.of(thread, forged)).toBeNull();
  });
});
