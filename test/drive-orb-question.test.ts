// @vitest-environment happy-dom
//
// A question on Handler mode's orb (public/js/drive-orb.js): shown from its
// first word, and the orb tells the server it was in view only when all of it
// was. happy-dom lays nothing out, so the bubble's sizes are set here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((m: { data: unknown }) => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); setTimeout(() => this.onopen?.(), 0); }
  send(data: unknown) { this.sent.push(String(data)); }
  close() { this.readyState = 3; }
}

const LINE_CHARS = 40;
const LINE_PX = 18;
const ROOM_PX = 130;
const bubble = () => document.getElementById("bubble")!;
const chat = () => FakeSocket.all.find((s) => s.url.includes("/ws/chat"))!;
const event = (ev: Record<string, unknown>) => chat().onmessage?.({ data: JSON.stringify({ type: "event", sessionId: "s1", event: ev }) });
const injects = () => chat().sent.map((d) => JSON.parse(d) as Record<string, unknown>).filter((m) => m.type === "inject");
const requested = (spoken: string | undefined, approvalId = "apr-1") => event({ type: "approval_requested", approvalId, toolName: "browser", context: "Press Pay.", ...(spoken === undefined ? {} : { spoken }) });

let says: (text: string) => void;
vi.mock("../public/js/drive-orb/voice.js", () => ({
  isStopCommand: () => false,
  startListening: async ({ on }: { on: (e: Record<string, unknown>) => void }) => { says = (text) => on({ kind: "final", text }); return { stop: () => {}, setMuted: () => {} }; },
}));

beforeEach(async () => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  window.history.replaceState(null, "", "?session=s1&token=t");
  document.body.innerHTML = `<span id="label"></span><button id="mic" class="off"></button><button id="stop"></button><button id="back"></button><div id="bubble" hidden></div>`;
  const height = () => Math.ceil((bubble().textContent ?? "").length / LINE_CHARS) * LINE_PX;
  Object.defineProperty(bubble(), "scrollHeight", { configurable: true, get: height });
  Object.defineProperty(bubble(), "clientHeight", { configurable: true, get: () => Math.min(height(), ROOM_PX) });
  vi.resetModules();
  // @ts-expect-error -- a browser script, loaded for what it does to the page
  await import("../public/js/drive-orb.js");
  await vi.advanceTimersByTimeAsync(20);
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a question on the orb", () => {
  it("is shown from its first word, and the answer names the card it was", () => {
    bubble().scrollTop = 500;
    requested("This can spend or move your money. Press Pay on example.com.");
    expect(bubble().textContent).toContain("This can spend or move your money.");
    expect(bubble().scrollTop).toBe(0);
    says("yes");
    expect(injects()).toMatchObject([{ message: "yes", surface: "drive-orb", asked: "apr-1" }]);
  });

  it.each([
    ["taller than the bubble has room for", `This can spend or move your money. ${"x".repeat(400)}`],
    ["too long to say at all", ""],
  ])("%s, it points to the app and claims nothing", (_what, spoken) => {
    requested(spoken);
    expect(bubble().textContent).toContain("in Agent X");
    says("yes");
    expect(injects()).toHaveLength(1);
    expect(injects()[0]).not.toHaveProperty("asked");
  });

  it("claims nothing for a card once it is settled", () => {
    requested("This can spend or move your money. Press Pay.");
    event({ type: "approval_resolved", approvalId: "apr-1", approved: true });
    says("yes");
    expect(injects()[0]).not.toHaveProperty("asked");
  });
});
