// ChatBridge tests — the data-channel ⇄ loopback /ws/chat relay, with NO real ws and
// NO real data channel. A fake ControlTransport stands in for the broker `chat` channel;
// a fake LoopbackChatSocket stands in for the desktop's own /ws/chat.

import { describe, it, expect } from "vitest";
import { ChatBridge, stampMobileOrigin, type LoopbackChatSocket } from "./chat-bridge.js";
import { phoneViewOf } from "./phone-view.js";
import type { ControlTransport } from "../screen-stream/peer.js";
import { MAX_CHUNK_CHARS } from "./vendor/protocol.js";

const HELLO = { type: "link_hello", chunks: true };

class FakeTransport implements ControlTransport {
  sent: string[] = [];
  private msg: ((t: string) => void) | null = null;
  private cls: (() => void) | null = null;
  send(text: string): void {
    this.sent.push(text);
  }
  onMessage(h: (t: string) => void): void {
    this.msg = h;
  }
  onClose(h: () => void): void {
    this.cls = h;
  }
  /** driver: the phone sent a chat frame over the data channel. */
  emit(obj: unknown): void {
    this.msg?.(JSON.stringify(obj));
  }
  /** driver: the data channel closed. */
  drop(): void {
    this.cls?.();
  }
}

class FakeLoopback implements LoopbackChatSocket {
  sent: string[] = [];
  closed = false;
  private openH: (() => void) | null = null;
  private msg: ((t: string) => void) | null = null;
  private cls: (() => void) | null = null;
  send(text: string): void {
    this.sent.push(text);
  }
  onOpen(h: () => void): void {
    this.openH = h;
  }
  onMessage(h: (t: string) => void): void {
    this.msg = h;
  }
  onClose(h: () => void): void {
    this.cls = h;
  }
  close(): void {
    this.closed = true;
  }
  /** drivers */
  open(): void {
    this.openH?.();
  }
  serverSend(obj: unknown): void {
    this.msg?.(JSON.stringify(obj));
  }
  serverClose(): void {
    this.cls?.();
  }
  get sentFrames(): unknown[] {
    return this.sent.map((s) => JSON.parse(s));
  }
}

function setup() {
  const loopback = new FakeLoopback();
  const bridge = new ChatBridge({ openLoopback: () => loopback });
  const transport = new FakeTransport();
  return { loopback, bridge, transport };
}

describe("ChatBridge", () => {
  it("relays phone chat frames to the loopback server once it is open", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);
    loopback.open();

    transport.emit({ type: "chat", sessionId: "s1", message: "hi" });
    // chat frames gain the bridge's origin stamp so the server knows the
    // sender is the phone app, not the desktop UI.
    expect(loopback.sentFrames).toEqual([{ type: "chat", sessionId: "s1", message: "hi", origin: "mobile" }]);
  });

  it("BUFFERS phone frames sent before the loopback ws connects, then flushes in order", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);

    // Phone speaks before the loopback finished connecting.
    transport.emit({ type: "subscribe", sessionId: "s1" });
    transport.emit({ type: "chat", sessionId: "s1", message: "first" });
    expect(loopback.sent).toHaveLength(0); // nothing forwarded yet

    loopback.open();
    expect(loopback.sentFrames).toEqual([
      { type: "subscribe", sessionId: "s1" },
      { type: "chat", sessionId: "s1", message: "first", origin: "mobile" },
    ]);
  });

  describe("stampMobileOrigin", () => {
    it("stamps chat frames with origin mobile", () => {
      expect(JSON.parse(stampMobileOrigin(JSON.stringify({ type: "chat", sessionId: "s1", message: "hi" }))))
        .toEqual({ type: "chat", sessionId: "s1", message: "hi", origin: "mobile" });
    });

    it("overwrites a spoofed origin on the phone's own frame", () => {
      // The bridge is the authority on where the frame came from.
      expect(JSON.parse(stampMobileOrigin(JSON.stringify({ type: "chat", origin: "web" }))))
        .toEqual({ type: "chat", origin: "mobile" });
    });

    it("stamps a message sent while a turn runs and a reply to an inbox item", () => {
      for (const type of ["inject", "inbox_reply"]) {
        expect(JSON.parse(stampMobileOrigin(JSON.stringify({ type, text: "hi" })))).toEqual({ type, text: "hi", origin: "mobile" });
      }
    });

    it("leaves frames that carry no message untouched", () => {
      const subscribe = JSON.stringify({ type: "subscribe", sessionId: "s1" });
      expect(stampMobileOrigin(subscribe)).toBe(subscribe);
      const stop = JSON.stringify({ type: "stop", sessionId: "s1" });
      expect(stampMobileOrigin(stop)).toBe(stop);
    });

    it("relays non-JSON verbatim", () => {
      expect(stampMobileOrigin("not json")).toBe("not json");
    });
  });

  it("relays server events back to the phone over the data channel", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);
    loopback.open();

    loopback.serverSend({ type: "event", sessionId: "s1", event: { kind: "token", text: "yo" } });
    expect(transport.sent.map((s) => JSON.parse(s))).toEqual([
      HELLO,
      { type: "event", sessionId: "s1", event: { kind: "token", text: "yo" } },
    ]);
  });

  it("sends a big server frame whole to a phone that never said hello (an older build)", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);
    loopback.open();
    const big = { type: "session_snapshot", sessionId: "s1", blob: "z".repeat(MAX_CHUNK_CHARS * 2) };
    loopback.serverSend(big);
    expect(transport.sent.map((s) => JSON.parse(s))).toEqual([HELLO, big]);
  });

  it("chunks big server frames once the phone said hello, and joins the phone's chunks", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);
    loopback.open();
    transport.emit(HELLO);
    expect(loopback.sent).toEqual([]); // the hello is the link's, not the server's

    const big = { type: "event", sessionId: "s1", event: { type: "tool_end", result: "r".repeat(MAX_CHUNK_CHARS * 2) } };
    loopback.serverSend(big);
    const parts = transport.sent.slice(1).map((s) => JSON.parse(s) as { t: string; b: string });
    expect(parts.length).toBe(3);
    expect(JSON.parse(parts.map((p) => p.b).join(""))).toEqual(big);

    const photo = JSON.stringify({ type: "chat", sessionId: "s1", message: "see", attachments: [{ dataUrl: "d".repeat(MAX_CHUNK_CHARS * 2) }] });
    const n = Math.ceil(photo.length / MAX_CHUNK_CHARS);
    for (let i = 0; i < n; i += 1) transport.emit({ t: "chunk", id: "c1", i, n, b: photo.slice(i * MAX_CHUNK_CHARS, (i + 1) * MAX_CHUNK_CHARS) });
    expect(loopback.sentFrames).toEqual([{ ...JSON.parse(photo), origin: "mobile" }]);
  });

  it("closes the loopback when the data channel closes", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);
    loopback.open();

    transport.drop();
    expect(loopback.closed).toBe(true);
  });

  it("stops forwarding after close (idempotent)", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);
    loopback.open();

    bridge.close();
    bridge.close(); // idempotent
    transport.emit({ type: "chat", sessionId: "s1", message: "late" });
    expect(loopback.sent).toHaveLength(0);
    expect(loopback.closed).toBe(true);
  });

  it("survives a loopback drop without throwing (data channel stays for re-bridge)", () => {
    const { loopback, bridge, transport } = setup();
    bridge.attach(transport);
    loopback.open();
    loopback.serverClose();
    // A frame after the loopback dropped is buffered, not thrown.
    expect(() => transport.emit({ type: "chat", sessionId: "s1", message: "x" })).not.toThrow();
  });

  describe("a loopback that drops under a live channel", () => {
    function reopening() {
      const sockets: FakeLoopback[] = [];
      const timers: Array<() => void> = [];
      const bridge = new ChatBridge({
        openLoopback: () => { const s = new FakeLoopback(); sockets.push(s); return s; },
        schedule: (fn) => { timers.push(fn); },
      });
      const transport = new FakeTransport();
      bridge.attach(transport);
      sockets[0]!.open();
      return { bridge, transport, sockets, runTimers: () => timers.splice(0).forEach((fn) => fn()) };
    }

    it("reopens, puts the phone's chats back with the last reply it holds, and asks for the snapshots again", () => {
      const { transport, sockets, runTimers } = reopening();
      transport.emit({ type: "subscribe", sessionId: "s1", historyAsOf: 5 });
      transport.emit({ type: "chat", sessionId: "s2", message: "hi", attachments: [] });
      transport.emit({ type: "inbox_list" });
      sockets[0]!.serverSend({ type: "event", sessionId: "s1", event: { type: "done", usage: {}, opId: "op-9" } });

      sockets[0]!.serverClose();
      expect(sockets).toHaveLength(1); // not before the delay
      runTimers();
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      expect(sockets[1]!.sentFrames).toEqual([
        { type: "subscribe", sessionId: "s1", doneOpId: "op-9" },
        { type: "subscribe", sessionId: "s2" },
        { type: "inbox_list" },
      ]);

      sockets[1]!.serverSend({ type: "inbox_changed" });
      expect(transport.sent.map((t) => JSON.parse(t)).at(-1)).toEqual({ type: "inbox_changed" });
    });

    it("sends a message the phone sent meanwhile, once, after the restore", () => {
      const { transport, sockets, runTimers } = reopening();
      transport.emit({ type: "subscribe", sessionId: "s1" });
      sockets[0]!.serverClose();
      transport.emit({ type: "subscribe", sessionId: "s1" });
      transport.emit({ type: "chat", sessionId: "s1", message: "still there?" });
      runTimers();
      sockets[1]!.open();
      expect(sockets[1]!.sentFrames).toEqual([
        { type: "subscribe", sessionId: "s1" },
        { type: "chat", sessionId: "s1", message: "still there?", origin: "mobile" },
      ]);
    });

    it("keeps what the phone says is on its screen, and passes by one it cannot read: neither goes to the server or is answered", () => {
      const { transport, sockets } = reopening();
      const sentBefore = transport.sent.length;
      transport.emit({ type: "chat_on_screen", chatId: "in-sight" });
      expect(phoneViewOf("in-sight")).toBe("showing");
      for (const chatId of [undefined, 7, "", {}, ["other"]]) transport.emit({ type: "chat_on_screen", chatId });
      transport.emit({ type: "chat_on_screen", sessionId: "other" });
      expect([phoneViewOf("in-sight"), phoneViewOf("other")]).toEqual(["showing", expect.not.stringMatching("showing")]);
      transport.emit({ type: "chat_on_screen", chatId: null });
      expect(phoneViewOf("in-sight")).not.toBe("showing");
      sockets[0]!.open();
      expect(sockets[0]!.sentFrames).toEqual([]);
      expect(transport.sent).toHaveLength(sentBefore);
      transport.drop();
    });

    it("forgets an unsubscribed chat, and does not reopen after the channel or the bridge closed", () => {
      const { bridge, transport, sockets, runTimers } = reopening();
      transport.emit({ type: "subscribe", sessionId: "s1" });
      transport.emit({ type: "unsubscribe", sessionId: "s1" });
      sockets[0]!.serverClose();
      runTimers();
      sockets[1]!.open();
      expect(sockets[1]!.sent).toEqual([]);

      transport.drop();
      runTimers();
      bridge.close();
      runTimers();
      expect(sockets).toHaveLength(2);
    });
  });
});

