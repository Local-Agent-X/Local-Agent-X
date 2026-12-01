/**
 * Webhooks through the broker (hook-bridge.ts): the main connection sends its
 * hook list only to a broker that said it takes hooks (an older one would
 * refuse the frame and end the connection), re-sends it when the hooks
 * change, and answers a call in-process with the handler's status. A
 * connection that is not the main one never sends or answers.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BrokerScreenDialer } from "./broker-screen-dialer.js";
import { DataChannelControl } from "./control-channel.js";
import { addHookSender, announceHooks, answerHookCall, setHookHandler } from "./hook-bridge.js";
import type { SocketAdapter, CloseReason } from "./vendor/socket-adapter.js";

class FakeSocket implements SocketAdapter {
  sent: string[] = [];
  private msg: ((d: string) => void) | null = null;
  send(text: string): void { this.sent.push(text); }
  close(_reason: CloseReason): void { /* not under test */ }
  onMessage(h: (d: string) => void): void { this.msg = h; }
  onClose(_h: (c: number, r: string) => void): void { /* not under test */ }
  deliver(frame: unknown): void { this.msg?.(JSON.stringify(frame)); }
  get frames(): Array<{ type: string; [k: string]: unknown }> { return this.sent.map((s) => JSON.parse(s)); }
}

const HOOK = `hook-${"c".repeat(32)}`;
let ids = [HOOK];
const answered: string[] = [];

function dialer(answersHooks: boolean): { socket: FakeSocket; d: BrokerScreenDialer } {
  const socket = new FakeSocket();
  const d = new BrokerScreenDialer({ socket, control: new DataChannelControl(), answersHooks, createSession: () => ({ handle: () => {}, disconnect: () => {} }) as never });
  return { socket, d };
}

afterEach(() => { setHookHandler(null); ids = [HOOK]; answered.length = 0; });

describe("the hook bridge", () => {
  it("answers 503 until the agents side has registered, then the handler's status", () => {
    expect(answerHookCall({ hookId: HOOK, body: "", contentType: "" })).toBe(503);
    setHookHandler({ ids: () => ids, answer: (call) => { answered.push(call.body); return 202; } });
    expect(answerHookCall({ hookId: HOOK, body: "x", contentType: "" })).toBe(202);
    expect(answered).toEqual(["x"]);
  });

  it("a sender gets the list at once and on every change, until it stops", () => {
    setHookHandler({ ids: () => ids, answer: () => 202 });
    const got: string[][] = [];
    const stop = addHookSender((list) => got.push(list));
    ids = [];
    announceHooks();
    stop();
    announceHooks();
    expect(got).toEqual([[HOOK], []]);
  });
});

describe("the main broker connection", () => {
  it("sends nothing to a broker that did not say it takes hooks", () => {
    setHookHandler({ ids: () => ids, answer: () => 202 });
    const { socket } = dialer(true);
    socket.deliver({ type: "joined", role: "desktop", peerPresent: false });
    socket.deliver({ type: "hook", id: "h1", hookId: HOOK, body: "{}", contentType: "" });
    expect(socket.frames.filter((f) => f.type.startsWith("hook"))).toEqual([]);
  });

  it("sends its hooks to a broker that takes them, and answers a call with the job's status", () => {
    setHookHandler({ ids: () => ids, answer: (call) => (call.hookId === HOOK ? 202 : 404) });
    const { socket } = dialer(true);
    socket.deliver({ type: "joined", role: "desktop", peerPresent: false, hooks: true });
    socket.deliver({ type: "hook", id: "h1", hookId: HOOK, body: "{}", contentType: "application/json" });
    ids = [];
    announceHooks();
    expect(socket.frames.filter((f) => f.type.startsWith("hook"))).toEqual([
      { type: "hooks", ids: [HOOK] },
      { type: "hook-result", id: "h1", status: 202 },
      { type: "hooks", ids: [] },
    ]);
  });

  it("a connection that is not the pairing's main one neither sends nor answers", () => {
    setHookHandler({ ids: () => ids, answer: () => 202 });
    const { socket } = dialer(false);
    socket.deliver({ type: "joined", role: "desktop", peerPresent: false, hooks: true });
    socket.deliver({ type: "hook", id: "h1", hookId: HOOK, body: "{}", contentType: "" });
    expect(socket.frames.filter((f) => f.type.startsWith("hook"))).toEqual([]);
  });
});

describe("a hook's public address", () => {
  it("is on the broker this desktop dials, as https", async () => {
    const { publicHookBase } = await import("./hook-bridge.js");
    expect(publicHookBase({})).toBe("https://broker.agentxos.ai/hooks/");
    expect(publicHookBase({ LAX_BROKER_URL: "ws://localhost:8787/" })).toBe("http://localhost:8787/hooks/");
  });
});
