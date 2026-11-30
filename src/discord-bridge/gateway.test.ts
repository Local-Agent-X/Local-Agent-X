import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscordGateway, type GatewaySocket } from "./gateway.js";

class FakeSocket implements GatewaySocket {
  sent: any[] = [];
  closedWith: number | undefined;
  private handlers: Record<string, ((arg: any) => void)[]> = {};
  constructor(readonly url: string) {}
  on(event: string, listener: (arg: any) => void): this { (this.handlers[event] ??= []).push(listener); return this; }
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(code?: number): void { this.closedWith = code; }
  frame(op: number, d: unknown, extra: Record<string, unknown> = {}): void { for (const h of this.handlers.message ?? []) h(JSON.stringify({ op, d, ...extra })); }
  drop(code: number): void { for (const h of this.handlers.close ?? []) h(code); }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const events = { ready: vi.fn(), dispatch: vi.fn(), fatal: vi.fn() };
  const gateway = new DiscordGateway("TOKEN", events, (url) => { const s = new FakeSocket(url); sockets.push(s); return s; });
  return { gateway, sockets, events, last: () => sockets[sockets.length - 1] };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("Discord gateway", () => {
  it("identifies with the direct-message intent only, so no privileged intent is needed", () => {
    const { gateway, last } = harness();
    gateway.start();
    last().frame(10, { heartbeat_interval: 1000 });
    expect(last().sent[0]).toMatchObject({ op: 2, d: { token: "TOKEN", intents: 1 << 12 } });
    gateway.stop();
  });

  it("reports READY and passes every other event through", () => {
    const { gateway, last, events } = harness();
    gateway.start();
    last().frame(10, { heartbeat_interval: 1000 });
    last().frame(0, { session_id: "S", resume_gateway_url: "wss://resume.test", user: { id: "1", username: "bot" } }, { t: "READY", s: 1 });
    last().frame(0, { id: "m1" }, { t: "MESSAGE_CREATE", s: 2 });
    expect(events.ready).toHaveBeenCalledWith({ id: "1", username: "bot" });
    expect(events.dispatch).toHaveBeenCalledWith("MESSAGE_CREATE", { id: "m1" });
    gateway.stop();
  });

  it("heartbeats with the last sequence, and replaces a socket that stops acknowledging", () => {
    const { gateway, sockets, last } = harness();
    gateway.start();
    const first = last();
    first.frame(10, { heartbeat_interval: 1000 });
    first.frame(0, { session_id: "S", resume_gateway_url: "wss://resume.test", user: { id: "1", username: "bot" } }, { t: "READY", s: 7 });
    vi.advanceTimersByTime(1000);
    expect(first.sent.at(-1)).toEqual({ op: 1, d: 7 });
    vi.advanceTimersByTime(1000); // no ACK came: zombie
    expect(first.closedWith).toBe(4000);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    expect(last().url).toContain("wss://resume.test");
    last().frame(10, { heartbeat_interval: 1000 });
    expect(last().sent[0]).toMatchObject({ op: 6, d: { token: "TOKEN", session_id: "S", seq: 7 } });
    gateway.stop();
  });

  it("stops for good on a refused token instead of retrying", () => {
    const { gateway, sockets, last, events } = harness();
    gateway.start();
    last().drop(4004);
    expect(events.fatal).toHaveBeenCalledWith(expect.stringContaining("refused the bot token"));
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(1);
  });

  it("reconnects with backoff after an ordinary drop, identifying afresh when the session cannot resume", () => {
    const { gateway, sockets, last } = harness();
    gateway.start();
    last().frame(10, { heartbeat_interval: 1000 });
    last().frame(0, { session_id: "S", resume_gateway_url: "wss://resume.test", user: { id: "1", username: "bot" } }, { t: "READY", s: 3 });
    last().drop(4009);
    vi.advanceTimersByTime(5000);
    expect(sockets).toHaveLength(2);
    last().frame(10, { heartbeat_interval: 1000 });
    expect(last().sent[0].op).toBe(2);
    gateway.stop();
  });
});
