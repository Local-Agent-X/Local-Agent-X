// @vitest-environment happy-dom
// "Send now" under a message that waits for the agent. Drives the real script on
// the events the server sends (src/chat-ws/send-now.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js/chat-send-now.js"), "utf8");
interface Api { heard(s: string, e: object): boolean; attach(n: Element, s: string, id: string): void; snapshot(s: string, ops: string[]): void; draw(): void }
let api: Api;
let sent: unknown[];
const g = globalThis as unknown as Record<string, unknown>;
const offer = (injectId: string) => api.heard("c", { type: "inject_queued", injectId, canSendNow: true });
const answer = (injectId: string, state: string) => api.heard("c", { type: "send_now_result", injectId, state });
const shown = () => [...document.querySelectorAll(".send-now")].map((el) => `${(el.parentElement as HTMLElement).dataset.injectId}:${el.textContent}${el.tagName === "BUTTON" ? "!" : ""}`);
const click = () => (document.querySelector("button.send-now") as HTMLButtonElement).click();

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  document.body.innerHTML = `<div id="messages"><div data-inject-id="i1"></div><div data-inject-id="i2"></div></div>`;
  sent = [];
  g.activeChat = { id: "c" };
  g.chatWs = { readyState: WebSocket.OPEN, send: (s: string) => sent.push(JSON.parse(s)) };
  new Function(source)();
  api = (window as unknown as { laxSendNow: Api }).laxSendNow;
});
afterEach(() => { vi.useRealTimers(); });

describe("Send now under a waiting message", () => {
  it("comes after three seconds, under the oldest only, and never where the server does not offer it", () => {
    api.heard("c", { type: "inject_queued", injectId: "i1" });
    vi.advanceTimersByTime(5000);
    expect(shown()).toEqual([]);
    offer("i1"); offer("i2");
    vi.advanceTimersByTime(2900);
    expect(shown()).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(shown()).toEqual(["i1:Send now!"]);
  });

  it("asks once, waits for the answer, and is back after eight seconds without one", () => {
    offer("i1"); vi.advanceTimersByTime(3000);
    click();
    expect(sent).toEqual([{ type: "send_now", sessionId: "c", injectId: "i1" }]);
    expect(shown()).toEqual(["i1:Sending now…"]);
    vi.advanceTimersByTime(7900);
    expect(shown()).toEqual(["i1:Sending now…"]);
    vi.advanceTimersByTime(200);
    expect(shown()).toEqual(["i1:Send now!"]);
  });

  it("says when it must wait for the step, in a tab that did not ask too", () => {
    offer("i1"); vi.advanceTimersByTime(3000);
    expect(answer("i1", "after_step")).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(shown()).toEqual(["i1:Will be read when this step ends"]);
    offer("i1");
    expect(shown()).toEqual(["i1:Send now!"]);
  });

  it("goes when the message is read, and to the next one three seconds later", () => {
    offer("i1"); offer("i2"); vi.advanceTimersByTime(3000);
    click(); answer("i1", "interrupting");
    expect(shown()).toEqual(["i1:Sending now…"]);
    expect(api.heard("c", { type: "inject_consumed", injectId: "i1" })).toBe(false);
    expect(shown()).toEqual([]);
    vi.advanceTimersByTime(3000);
    expect(shown()).toEqual(["i2:Send now!"]);
    answer("i2", "gone");
    expect(shown()).toEqual([]);
  });

  it("goes with the turn, and with a server that runs nothing", () => {
    offer("i1"); vi.advanceTimersByTime(3000);
    api.heard("c", { type: "done" });
    expect(shown()).toEqual([]);
    offer("i1"); vi.advanceTimersByTime(3000);
    api.snapshot("c", ["op"]);
    expect(shown()).toEqual(["i1:Send now!"]);
    api.snapshot("c", []);
    expect(shown()).toEqual([]);
  });

  it("stays when a provider is tried again: the offer comes again behind the notice", () => {
    offer("i1"); vi.advanceTimersByTime(3000);
    api.heard("c", { type: "error" }); offer("i1");
    vi.advanceTimersByTime(60_000);
    expect(shown()).toEqual(["i1:Send now!"]);
    click();
    expect(sent).toHaveLength(1);
  });

  // A command that a Stop held back was sent to start a turn: its row has the
  // id it was sent with, and no queue state.
  it("comes under a message sent to start a turn, however it was drawn", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js/chat-render.js"), "utf8");
    g.addMessageEl = (role: string, text: string) => {
      const el = document.createElement("div");
      el.className = `msg ${role}`; el.textContent = text;
      return document.getElementById("messages")!.appendChild(el);
    };
    const renderMessage = new Function(`${source}; return renderMessage;`)() as (m: object) => void;
    const row = { role: "user", content: "/tidy", _clientMessageId: "c1" };
    renderMessage(row);
    offer("c1");
    vi.advanceTimersByTime(3000);
    expect(shown()).toEqual(["c1:Send now!"]);
    document.getElementById("messages")!.innerHTML = "";
    renderMessage(row);
    expect(shown()).toEqual(["c1:Send now!"]);
    delete g.addMessageEl;
  });

  it("sends nothing while the socket is down, and shows only in its own chat", () => {
    offer("i1"); vi.advanceTimersByTime(3000);
    (g.chatWs as { readyState: number }).readyState = WebSocket.CLOSED;
    click();
    expect(sent).toEqual([]);
    g.activeChat = { id: "other" };
    api.draw();
    expect(shown()).toEqual([]);
  });
});
