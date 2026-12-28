// @vitest-environment happy-dom
//
// Regression (2026-12-27): a video sent mid-turn played for a few seconds, went
// black, and the chat jumped, over and over until the turn ended. The live
// bubble is rebuilt on every stream event, and each rebuild made a new <video>.
// The player already on screen must be the one that stays, through every live
// swap, the terminal paint and a full thread rebuild.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const load = <T>(file: string, ret: string): T =>
  // eslint-disable-next-line no-new-func
  new Function(`${readFileSync(join(here, "../public/js/" + file), "utf8")}; return ${ret};`)() as T;

let swapBubble: (oldNode: Element, fresh: Element) => void;
let captureMedia: (root: Element) => Map<string, Element[]>;
let carryMedia: (kept: Map<string, Element[]>, fresh: Element) => void;

const bubble = (html: string): HTMLElement => {
  const el = document.createElement("div");
  el.className = "msg assistant";
  el.innerHTML = `<div class="msg-body">${html}</div>`;
  return el;
};
const VIDEO = '<div class="tool-media-preview"><video src="/videos/a.mp4"></video></div>';

beforeEach(() => {
  document.body.innerHTML = '<div id="messages"></div>';
  ({ swapBubble, captureMedia, carryMedia } = load("chat-render-open-state.js", "{ swapBubble, captureMedia, carryMedia }"));
});

function show(html: string): HTMLElement {
  const node = bubble(html);
  document.getElementById("messages")!.appendChild(node);
  return node;
}

describe("media survives a rebuilt bubble", () => {
  it("keeps the same player across many swaps while the text around it grows", () => {
    let node = show(VIDEO);
    const player = node.querySelector("video")!;
    for (let i = 1; i <= 5; i++) {
      const fresh = bubble(`<p>step ${i}</p>${VIDEO}<p>more</p>`);
      const copy = fresh.querySelector("video")!;
      swapBubble(node, fresh);
      expect(copy.hasAttribute("src")).toBe(false); // the copy never loads the file
      expect(node.isConnected).toBe(false);
      node = fresh;
    }
    expect([...document.querySelectorAll("video")]).toEqual([player]);
    expect(player.getAttribute("src")).toBe("/videos/a.mp4");
    expect(player.parentElement!.className).toBe("tool-media-preview");
    expect(player.closest(".msg-body")!.textContent).toBe("step 5more");
  });

  it("pairs by file, so a new clip above does not take the playing one's place", () => {
    const node = show(VIDEO);
    const player = node.querySelector("video")!;
    const fresh = bubble(`<video src="/videos/b.mp4"></video>${VIDEO}`);
    const added = fresh.querySelector("video")!;
    swapBubble(node, fresh);
    expect([...document.querySelectorAll("video")]).toEqual([added, player]);
  });

  it("a file shown twice keeps both elements, in order", () => {
    const twice = '<img src="/images/x.png"><img src="/images/x.png">';
    const node = show(twice);
    const before = [...node.querySelectorAll("img")];
    before.forEach((img) => Object.defineProperty(img, "complete", { value: false }));
    swapBubble(node, bubble(twice));
    expect([...document.querySelectorAll("img")]).toEqual(before);
  });

  it("media the rebuild no longer draws is gone", () => {
    swapBubble(show(VIDEO), bubble("<p>text</p>"));
    expect(document.querySelector("video")).toBeNull();
  });

  it("a player that failed is replaced, so the file is tried again", () => {
    const node = show(VIDEO);
    const failed = node.querySelector("video")!;
    Object.defineProperty(failed, "error", { value: { code: 4 } });
    const fresh = bubble(VIDEO);
    const copy = fresh.querySelector("video")!;
    swapBubble(node, fresh);
    expect([...document.querySelectorAll("video")]).toEqual([copy]);
    expect(copy.getAttribute("src")).toBe("/videos/a.mp4");
  });

  it("survives a wiped and rebuilt thread (renderMessages)", () => {
    const player = show(VIDEO).querySelector("video")!;
    const messages = document.getElementById("messages")!;
    const kept = captureMedia(messages);
    messages.innerHTML = "";
    show(VIDEO);
    carryMedia(kept, messages);
    expect([...document.querySelectorAll("video")]).toEqual([player]);
  });
});

// Every path that redraws a bubble goes through the carry.
describe("the render paths use it", () => {
  const src = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");
  it("live swap and terminal paint swap through swapBubble only", () => {
    const live = src("chat-render-live.js");
    expect(live.match(/^\s*swapBubble\(oldNode, fresh\);/gm)).toHaveLength(2);
    expect(live).not.toContain("replaceWith(");
  });
  it("the full render captures before its wipe and carries after the rows", () => {
    const full = src("chat-render.js");
    const wipe = full.indexOf("captureMedia(el)");
    expect(wipe).toBeGreaterThan(0);
    expect(full.indexOf("el.innerHTML = '';", wipe)).toBeGreaterThan(wipe);
    expect(full.indexOf("carryMedia(media, el)")).toBeGreaterThan(full.indexOf("el.innerHTML = '';", wipe));
  });
});
