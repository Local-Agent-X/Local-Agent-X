// @vitest-environment happy-dom
//
// Opening a side panel narrows #messages; the transcript re-wraps taller and
// the reader's place used to slide up out of view. chat-scroll-anchor.js holds
// it: the tail stays put for a reader parked at the bottom, the first visible
// row keeps its offset for a reader up in history. Layout is faked: each row's
// height is a function of the scroller's width, and rects follow scrollTop.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

type Api = { _initChatScrollAnchor: (el: HTMLElement) => { take: () => void; onResize: () => void } };

let el: HTMLElement;
let width = 800;
let height = 400;
let scrollTop = 0;
const ROWS = 20;
// Narrower column → taller rows (text re-wraps).
const rowH = () => Math.round(100 * (800 / width));
const contentH = () => ROWS * rowH();

function fakeLayout() {
  Object.defineProperty(el, "clientWidth", { get: () => width, configurable: true });
  Object.defineProperty(el, "clientHeight", { get: () => height, configurable: true });
  Object.defineProperty(el, "scrollHeight", { get: () => contentH(), configurable: true });
  Object.defineProperty(el, "scrollTop", {
    get: () => scrollTop,
    set: (v: number) => { scrollTop = Math.max(0, Math.min(v, contentH() - height)); },
    configurable: true,
  });
  el.getBoundingClientRect = () => ({ top: 0, bottom: height } as DOMRect);
  Array.from(el.children).forEach((row, i) => {
    const r = row as HTMLElement;
    r.getBoundingClientRect = () => ({ top: i * rowH() - scrollTop, bottom: (i + 1) * rowH() - scrollTop } as DOMRect);
    r.getClientRects = () => [r.getBoundingClientRect()] as unknown as DOMRectList;
  });
}

let api: Api;
const g = globalThis as Record<string, unknown>;

beforeEach(() => {
  width = 800; height = 400; scrollTop = 0;
  document.body.innerHTML = '<div id="messages"></div>';
  el = document.getElementById("messages")!;
  for (let i = 0; i < ROWS; i++) {
    const d = document.createElement("div");
    d.className = "msg";
    el.appendChild(d);
  }
  fakeLayout();
  // Content bottom relative to the scroller's bottom edge.
  g._distFromContentBottom = () => contentH() - scrollTop - height;
  const src = readFileSync(join(here, "../public/js/chat-scroll-anchor.js"), "utf8");
  // eslint-disable-next-line no-new-func
  api = new Function(`${src}; return { _initChatScrollAnchor };`)();
});

describe("chat scroll anchor", () => {
  it("keeps a reader at the bottom at the bottom when the column narrows", () => {
    const a = api._initChatScrollAnchor(el);
    el.scrollTop = contentH() - height; // parked at the tail
    a.take();
    width = 400; // a side panel opened
    a.onResize();
    expect(contentH() - scrollTop - height).toBe(0);
  });

  it("keeps the row a reader is on in place when the column narrows", () => {
    const a = api._initChatScrollAnchor(el);
    el.scrollTop = 550; // row 5, 50px of it scrolled past
    a.take();
    width = 400;
    a.onResize();
    const row5 = el.children[5] as HTMLElement;
    expect(row5.getBoundingClientRect().top).toBe(-50);
  });

  it("restores the place after the transcript was hidden and shown", () => {
    const a = api._initChatScrollAnchor(el);
    el.scrollTop = contentH() - height;
    a.take();
    const w = width, h = height;
    width = 0; height = 0; scrollTop = 0; // display:none drops scrollTop
    a.onResize();
    width = w; height = h;
    a.onResize();
    expect(contentH() - scrollTop - height).toBe(0);
  });

  it("ignores the clamp scroll the browser fires before the resize callback", () => {
    const a = api._initChatScrollAnchor(el);
    el.scrollTop = 550;
    a.take();
    width = 400;
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
    a.onResize();
    expect((el.children[5] as HTMLElement).getBoundingClientRect().top).toBe(-50);
  });
});
