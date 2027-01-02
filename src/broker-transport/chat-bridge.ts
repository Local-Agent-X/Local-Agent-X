// ChatBridge — carries chat over the broker peer instead of the tailnet.
//
// WHY: over the tailnet the phone opened a WebSocket to the desktop's /ws/chat (on the
// 100.x.x.x bind) and spoke the chat protocol (chat/stop/subscribe ⇄ event/active_chats).
// Off the tailnet, that same protocol rides the broker peer's `chat` DATA CHANNEL (E2E,
// no third party). This bridge sits on the DESKTOP and relays that data channel to the
// desktop's OWN /ws/chat over loopback (127.0.0.1) — so the chat pipeline (chat-ws,
// run-turn, sessions) is completely UNCHANGED: the bridge is just another local client,
// exactly as the tailnet phone was. The phone sends byte-identical frames either way.
//
// Pure over an injected loopback-socket factory so the relay + buffering unit-tests with
// fakes (no real ws, no real data channel). The production factory opens a real ws to
// ws://127.0.0.1:<port>/ws/chat with the operator token.

import type { ControlTransport } from "../screen-stream/peer.js";
import { ChunkedLink } from "./vendor/protocol.js";
import { createLogger } from "../logger.js";
import { ChatResume } from "./chat-resume.js";
import { notePhoneFrame, phoneLinkClosed, phoneLinkOpened } from "./phone-view.js";

const logger = createLogger("broker-transport.chat-bridge");

/** The phone's frames that carry the user's own words: a message, one sent while a
 *  turn runs, and a reply to an inbox item. */
const WORDS_FRAMES: ReadonlySet<unknown> = new Set(["chat", "inject", "inbox_reply"]);

/** Mark a phone frame that carries a message with its true origin so the chat
 *  pipeline (and the agent's channel-context prompt block) knows this user is on
 *  the AgentX phone app, not the desktop UI. Only the bridge can add this stamp — it sits on the
 *  desktop between the broker data channel and loopback /ws/chat, so the phone
 *  app itself needs no protocol change. Other frames and non-JSON ones pass
 *  through untouched. Exported for the bridge unit tests. */
export function stampMobileOrigin(text: string): string {
  try {
    const frame = JSON.parse(text) as { type?: unknown; origin?: unknown };
    if (typeof frame !== "object" || frame === null || !WORDS_FRAMES.has(frame.type)) return text;
    frame.origin = "mobile";
    return JSON.stringify(frame);
  } catch {
    return text; // not JSON — relay verbatim, the server will reject it
  }
}

/** A minimal loopback WS client to the desktop's own /ws/chat. Connects async, so
 *  `onOpen` fires once it's ready (sends before that are buffered by the bridge). */
export interface LoopbackChatSocket {
  send(text: string): void;
  onOpen(handler: () => void): void;
  onMessage(handler: (text: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

export interface ChatBridgeDeps {
  /** Open a fresh operator-authed loopback ws to /ws/chat. */
  openLoopback: () => LoopbackChatSocket;
  /** Run `fn` after `ms` (tests drive it by hand). */
  schedule?: (fn: () => void, ms: number) => void;
}

/** How long after a dropped loopback the bridge opens a new one. */
const LOOPBACK_REOPEN_MS = 1000;

function scheduleUnref(fn: () => void, ms: number): void {
  setTimeout(fn, ms).unref();
}

/** The chat seam the broker dialer wires the peer's `chat` data channel into. ChatBridge
 *  is the real impl (relays to loopback /ws/chat); NullChatChannel drops chat (used when
 *  chat-over-broker isn't wired — tests, or a view-only build). */
export interface ChatChannel {
  attach(transport: ControlTransport): void;
  close(): void;
}

/** Inert ChatChannel: the broker `chat` data channel is never bridged (chat stays on the
 *  tailnet). Lets the dialer default to "no chat over broker" without a null check. */
export class NullChatChannel implements ChatChannel {
  attach(_transport: ControlTransport): void {
    /* chat not bridged */
  }
  close(): void {
    /* nothing to tear down */
  }
}

/**
 * Relays one broker `chat` data channel ⇄ one loopback /ws/chat connection:
 *   data channel → loopback   (the phone's chat/stop/subscribe frames)
 *   loopback → data channel   (the server's event/active_chats frames)
 * Frames the phone sends before the loopback ws finishes connecting are BUFFERED and
 * flushed on open, so the first message after pairing isn't lost.
 *
 * A frame bigger than one data-channel message (~64 KB: a long tool result, a session
 * snapshot, a photo the phone attached) travels in chunks, both ways, once the phone on
 * this channel has said it can join them (vendor/chunks.ts). The loopback socket only
 * ever sees whole frames.
 */
export class ChatBridge implements ChatChannel {
  private transport: ControlTransport | null = null;
  private socket: LoopbackChatSocket | null = null;
  private socketOpen = false;
  /** Phone→server frames buffered until the loopback ws is open. */
  private readonly pending: string[] = [];
  private closed = false;

  constructor(private readonly deps: ChatBridgeDeps) {}

  /** Wire the data channel to a fresh loopback /ws/chat. Called when the broker peer
   *  surfaces its `chat` channel (already open, so `transport.send` is valid). */
  attach(transport: ControlTransport): void {
    if (this.closed) return;
    this.detach(); // drop any prior loopback — attach is re-entrant across peer rebuilds
    this.transport = transport;
    const chunks = new ChunkedLink(); // per channel: the phone behind a new one may be another build
    const resume = new ChatResume(); // per channel: a new one is a new link, which the phone re-subscribes
    transport.send(chunks.hello());
    this.openLoopback(transport, chunks, resume, false);
    phoneLinkOpened(transport);

    transport.onMessage((text) => {
      const whole = chunks.incoming(text); // null: the phone's hello, or part of a frame
      if (whole === null) return;
      resume.fromPhone(whole);
      if (notePhoneFrame(transport, whole)) return; // what is on its screen: no chat frame
      this.toServer(whole); // phone frame → server
    });
    // The chat data channel closed (the peer is rebuilding after a reconnect). Drop the
    // loopback but stay re-attachable — NOT a full close (that's the dialer-stop path).
    // A late close of a channel already replaced leaves the newer one alone.
    transport.onClose(() => { if (this.transport === transport) this.detach(); });
  }

  /** Open the loopback for this channel. `restoring`: the previous loopback dropped
   *  under a live channel, so the phone's subscriptions go back on the new one first. */
  private openLoopback(transport: ControlTransport, chunks: ChunkedLink, resume: ChatResume, restoring: boolean): void {
    const socket = this.deps.openLoopback();
    this.socket = socket;

    socket.onOpen(() => {
      if (this.socket !== socket) return; // a stale socket's late open — ignore
      this.socketOpen = true;
      if (restoring) for (const frame of resume.restoreFrames()) socket.send(frame);
      for (const frame of this.pending) if (!restoring || !resume.restores(frame)) socket.send(frame);
      this.pending.length = 0;
    });
    socket.onMessage((text) => {
      if (this.closed || this.socket !== socket) return;
      resume.fromDesktop(text);
      for (const part of chunks.outgoing(text)) transport.send(part); // server event → phone
    });
    socket.onClose(() => {
      // Identity-check so a stale socket's late close doesn't null a freshly re-attached one.
      if (this.socket !== socket) return;
      this.socketOpen = false;
      this.socket = null;
      if (this.closed || this.transport !== transport) return;
      // The loopback dropped under a live channel (the server's 24 h socket age, a missed
      // heartbeat). Reopen it: the phone sees no new link, so nothing else would.
      logger.warn("[broker-transport] chat loopback closed; reopening");
      (this.deps.schedule ?? scheduleUnref)(() => {
        if (this.closed || this.transport !== transport || this.socket !== null) return;
        this.openLoopback(transport, chunks, resume, true);
      }, LOOPBACK_REOPEN_MS);
    });
  }

  /** Drop the current loopback + buffered frames but stay re-attachable (the peer is
   *  rebuilding). Distinct from close(), which is the permanent teardown. */
  private detach(): void {
    if (this.transport) phoneLinkClosed(this.transport);
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
    this.socket = null;
    this.socketOpen = false;
    this.pending.length = 0;
    this.transport = null;
  }

  /** Forward a phone frame to the loopback server, buffering until it's connected. */
  private toServer(text: string): void {
    if (this.closed) return;
    const stamped = stampMobileOrigin(text);
    if (this.socketOpen && this.socket) this.socket.send(stamped);
    else this.pending.push(stamped);
  }

  /** Tear down with the data channel / session. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.transport) phoneLinkClosed(this.transport);
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
    this.socket = null;
    this.transport = null;
    this.pending.length = 0;
  }
}
