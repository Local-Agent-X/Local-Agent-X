// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * The notice for a send or control the server refused, from the real
 * public/js/chat-ws-handler.js fed real `error` frames. It sits over the chat
 * box, so it must never take a click and must leave the page once it has faded.
 * happy-dom does no hit-testing: "takes no clicks" is asserted through the
 * element's style and its removal, not through a click landing underneath.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, any>;

const SHOWN_MS = 4500;
const FADE_MS = 300;

const toasts = () => [...document.querySelectorAll<HTMLElement>("#control-error-toast")];
const fail = (message: string) => g.handleChatWsMessage({ data: JSON.stringify({ type: "error", message }) });

beforeAll(() => {
  g.handleProcessRelayDelivery = () => false;
  g.handleAgentFeedEvent = () => {};
  runInThisContext(readFileSync(join(here, "../public/js/chat-ws-handler.js"), "utf8"));
});

beforeEach(() => {
  document.body.innerHTML = "";
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

describe("the refused-send notice", () => {
  it("shows the message as text, announced, and takes no pointer events", () => {
    const text = "Not sent <img src=x onerror=1>";
    fail(text);
    expect(toasts()).toHaveLength(1);
    const [el] = toasts();
    expect(el.textContent).toBe(text);
    expect(el.children).toHaveLength(0);
    expect(el.getAttribute("role")).toBe("alert");
    expect(el.style.opacity).toBe("1");
    expect(el.style.pointerEvents).toBe("none");
  });

  it("fades, then leaves the document with no timer behind it", () => {
    const timersBefore = vi.getTimerCount();
    fail("Not sent");
    vi.advanceTimersByTime(SHOWN_MS);
    expect(toasts().map((el) => el.style.opacity)).toEqual(["0"]);
    vi.advanceTimersByTime(FADE_MS);
    expect(toasts()).toEqual([]);
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  // While the first is up, and while it is fading out.
  it.each([1000, SHOWN_MS + FADE_MS / 2])("a second failure %i ms later is the one notice, for its full time", (gap) => {
    const timersBefore = vi.getTimerCount();
    fail("first");
    vi.advanceTimersByTime(gap);
    fail("second");
    expect(toasts().map((el) => el.textContent)).toEqual(["second"]);
    vi.advanceTimersByTime(SHOWN_MS - 1);
    expect(toasts().map((el) => [el.textContent, el.style.opacity])).toEqual([["second", "1"]]);
    vi.advanceTimersByTime(1 + FADE_MS);
    expect(toasts()).toEqual([]);
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it("shows again after an earlier one has gone", () => {
    fail("first");
    vi.advanceTimersByTime(SHOWN_MS + FADE_MS);
    fail("second");
    expect(toasts().map((el) => [el.textContent, el.style.opacity])).toEqual([["second", "1"]]);
  });
});
