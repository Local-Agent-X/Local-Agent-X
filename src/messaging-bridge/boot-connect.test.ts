// A bot channel whose connect failed at startup because the network wasn't up
// tries again on its own; a refused token, or the user acting meanwhile, ends
// the retries.
import { describe, expect, it, vi } from "vitest";
import { connectAtBoot } from "./boot-connect.js";
import { backoffDelay, type ConnectionState, type BotConnectResult } from "./connection.js";

function fakeBridge(results: BotConnectResult[]) {
  let state: ConnectionState = "disconnected";
  const bridge = {
    calls: 0,
    connect: vi.fn(async () => {
      const result = results[Math.min(bridge.calls++, results.length - 1)];
      state = result.state;
      return result;
    }),
    getStatus: () => ({ state }),
    setState: (s: ConnectionState) => { state = s; },
  };
  return bridge;
}

function scheduler() {
  const waits: number[] = [];
  const queue: Array<() => void> = [];
  return { waits, schedule: (run: () => void, ms: number) => { waits.push(ms); queue.push(run); }, next: () => queue.shift()?.() };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("connectAtBoot", () => {
  it("tries again after a network failure, with the gateways' backoff, until it connects", async () => {
    const bridge = fakeBridge([
      { state: "error", error: "fetch failed", retryable: true },
      { state: "error", error: "fetch failed", retryable: true },
      { state: "connected", botName: "laxbot" },
    ]);
    const clock = scheduler();
    const onConnected = vi.fn();
    connectAtBoot("discord", bridge, { schedule: clock.schedule, onConnected });
    await settle(); clock.next();
    await settle(); clock.next();
    await settle();
    expect(bridge.connect).toHaveBeenCalledTimes(3);
    expect(clock.waits).toEqual([backoffDelay(1), backoffDelay(2)]);
    expect(onConnected).toHaveBeenCalledWith({ state: "connected", botName: "laxbot" });
  });

  it("stops at a token the service refused", async () => {
    const bridge = fakeBridge([{ state: "error", error: "Discord refused the token", retryable: false }]);
    const clock = scheduler();
    connectAtBoot("discord", bridge, { schedule: clock.schedule });
    await settle();
    expect(clock.waits).toEqual([]);
    expect(bridge.connect).toHaveBeenCalledTimes(1);
  });

  it("stops once the user acted (a Disconnect, or a Connect of their own that worked)", async () => {
    const bridge = fakeBridge([{ state: "error", retryable: true }]);
    const clock = scheduler();
    connectAtBoot("slack", bridge, { schedule: clock.schedule });
    await settle();
    bridge.setState("disconnected");
    clock.next();
    await settle();
    expect(bridge.connect).toHaveBeenCalledTimes(1);
  });
});
