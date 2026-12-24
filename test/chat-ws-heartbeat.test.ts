/**
 * The chat socket's heartbeat (connection-setup.ts). A connection can die with
 * no close event: a laptop that slept, a dropped network. The server pings
 * every 25 s and cuts a socket that has not answered by the next ping; without
 * that the dead socket stays in `clients` and replies are sent into it unseen.
 */

import { EventEmitter } from "node:events";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { WebSocket } from "ws";

// setupConnection's background work, as in chat-ws-connection-snapshot.test.ts:
// it needs op-store state and a module graph these cases have no use for.
vi.mock("../src/canonical-loop/public/process-relay.js", () => ({
  reconcileAllPendingProcessRelays: vi.fn(),
  reconcilePendingProcessRelaysInBackground: vi.fn(async () => {}),
}));
vi.mock("../src/autopilot/loop.js", () => ({
  listActiveAutopilotOps: () => [],
}));

const { clients } = await import("../src/chat-ws/state.js");
const { setupConnection } = await import("../src/chat-ws/connection-setup.js");

/** The documented cadence; connection-setup.ts does not export its constant. */
const HEARTBEAT_MS = 25_000;

/** Records what the server does to the socket. terminate() does not emit
 *  "close" by itself: a case that needs the close says so with drop(). */
class FakeSocket extends EventEmitter {
  readyState = 1;
  pings = 0;
  terminated = 0;
  send(): void {}
  ping(): void { this.pings += 1; }
  terminate(): void { this.terminated += 1; }
  /** The close event `ws` emits for a connection that ended without a close frame. */
  drop(): void {
    this.readyState = 3;
    this.emit("close", 1006, Buffer.from(""));
  }
}

function connect() {
  const socket = new FakeSocket();
  const ws = socket as unknown as WebSocket;
  setupConnection(ws);
  return { socket, ws };
}

const nextHeartbeat = () => vi.advanceTimersByTime(HEARTBEAT_MS);

describe("chat socket heartbeat", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    clients.clear();
  });

  it("cuts a socket that never answers, one interval after its first ping", () => {
    const { socket } = connect();

    nextHeartbeat();
    expect(socket.pings).toBe(1);
    expect(socket.terminated).toBe(0);

    nextHeartbeat();
    expect(socket.terminated).toBe(1);
    expect(socket.pings).toBe(1);
  });

  it("keeps a socket that answers every ping, and goes on pinging it", () => {
    const { socket, ws } = connect();

    for (let round = 1; round <= 5; round++) {
      nextHeartbeat();
      expect(socket.pings).toBe(round);
      expect(socket.terminated).toBe(0);
      socket.emit("pong");
    }
    expect(clients.has(ws)).toBe(true);
  });

  it("cuts a socket that answered once and then went silent", () => {
    const { socket } = connect();

    nextHeartbeat();
    socket.emit("pong");

    nextHeartbeat(); // this ping goes unanswered
    expect(socket.pings).toBe(2);
    expect(socket.terminated).toBe(0);

    nextHeartbeat();
    expect(socket.terminated).toBe(1);
    expect(socket.pings).toBe(2);
  });

  it("stops when the socket closes, leaving no timer behind", () => {
    const { socket } = connect();
    nextHeartbeat();
    socket.emit("pong");

    socket.drop();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(HEARTBEAT_MS * 4);
    expect(socket.pings).toBe(1);
    expect(socket.terminated).toBe(0);
  });

  it("no longer counts a silently dead socket as a connected client once it is cut", () => {
    const { socket, ws } = connect();
    // As in `ws`: terminating a socket is what makes its close event fire.
    socket.terminate = () => { socket.terminated += 1; socket.drop(); };
    const { ws: healthy, socket: healthySocket } = connect();

    nextHeartbeat();
    healthySocket.emit("pong");
    expect(clients.has(ws)).toBe(true);

    nextHeartbeat();
    expect(socket.terminated).toBe(1);
    expect([...clients.keys()]).toEqual([healthy]);
  });
});
