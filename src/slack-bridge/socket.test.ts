import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlackSocketClient, type SlackSocket } from "./socket.js";

class FakeSocket implements SlackSocket {
  sent: any[] = [];
  closed = false;
  private handlers: Record<string, ((arg: any) => void)[]> = {};
  on(event: string, listener: (arg: any) => void): this { (this.handlers[event] ??= []).push(listener); return this; }
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.closed = true; }
  frame(data: unknown): void { for (const h of this.handlers.message ?? []) h(JSON.stringify(data)); }
  drop(): void { for (const h of this.handlers.close ?? []) h(1006); }
}

const flush = () => vi.advanceTimersByTimeAsync(0);

function harness(openUrl = vi.fn(async () => "wss://socket.test")) {
  const sockets: FakeSocket[] = [];
  const events = { ready: vi.fn(), event: vi.fn(), fatal: vi.fn() };
  const client = new SlackSocketClient("xapp-TOKEN", events, { openUrl, openSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; } });
  return { client, sockets, events, openUrl, last: () => sockets[sockets.length - 1] };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("Slack Socket Mode client", () => {
  it("acknowledges every envelope at once and hands on the event", async () => {
    const { client, last, events } = harness();
    client.start();
    await flush();
    last().frame({ type: "hello" });
    last().frame({ envelope_id: "E1", type: "events_api", payload: { event_id: "Ev1", event: { type: "message", text: "hi" } } });
    expect(events.ready).toHaveBeenCalled();
    expect(last().sent).toEqual([{ envelope_id: "E1" }]);
    expect(events.event).toHaveBeenCalledWith({ type: "message", text: "hi" }, "Ev1");
    client.stop();
  });

  it("opens a fresh URL when Slack rotates the connection, and after a drop", async () => {
    const { client, sockets, last, openUrl } = harness();
    client.start();
    await flush();
    last().frame({ type: "disconnect", reason: "refresh_requested" });
    await flush();
    expect(sockets).toHaveLength(2);
    expect(sockets[0].closed).toBe(true);
    last().drop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(3);
    expect(openUrl).toHaveBeenCalledTimes(3);
    client.stop();
  });

  it("stops for good when Slack refuses the app token", async () => {
    const { client, sockets, events, openUrl } = harness(vi.fn(async () => { throw new Error("invalid_auth"); }));
    client.start();
    await flush();
    expect(events.fatal).toHaveBeenCalledWith(expect.stringContaining("connections:write"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
  });
});
