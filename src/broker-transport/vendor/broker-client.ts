// BrokerClient — the shared, transport-agnostic broker SIGNALING client both the
// desktop (Local-Agent-X) and mobile (agentxos-mobile) repos plug their existing
// WebRTC layer into. It REPLACES the tailnet /ws/chat rtc_* signaling: instead of
// passing offer/answer/ICE over the chat socket, each side pumps them through this
// client, which wraps them in the broker's ClientFrame/ServerFrame contract and
// drives the gated rendezvous lifecycle (spec/product.md flow 4; architecture
// "Transport"). See docs/integration-lax-mobile.md for the old→new wiring.
//
// It is a PURE state machine over two injected seams — a SocketAdapter (already
// connected to the broker connect URL) and a set of RTC hooks — so it carries NO
// real WebSocket / RTCPeerConnection / Cloudflare / React-Native types and unit
// tests entirely offline (deliverable §A). It does NOT open the socket or speak
// WebRTC itself; it routes frames and tells the host app what to do via hooks.
//
// Lifecycle (string-literal union, no enum — erasable TS):
//   connecting → joined → peer-present → closed | error
// Inbound frames are validated at the boundary (parseServerFrame) before they move
// the machine. Gate/auth errors and the broker's 4401/4403 closes are TERMINAL and
// surfaced via onError — never a silent hang (constitution §16).

import type { HookCallFrame, IceServer, RtcSignal, ServerFrame } from "./protocol.js";
import type { BrokerErrorCode } from "./protocol.js";
import { parseServerFrame } from "./parse-server-frame.js";
import { serializeClientFrame, type SocketAdapter } from "./socket-adapter.js";

/** Observable lifecycle state. A string-literal union (not an enum) so it erases
 *  cleanly under Node 24 type-stripping and matches the codebase's style. */
export type BrokerClientState = "connecting" | "joined" | "peer-present" | "closed" | "error";

/** The broker WebSocket close codes the client treats as terminal gate/auth
 *  failures. Mirrors workers/broker/src/worker.ts (4401 unauthorized, 4403 gate
 *  denied). Any other close (1000, 1006, …) is a transport drop, not a refusal. */
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_GATE_DENIED = 4403;

/** Hooks the host app's WebRTC layer supplies. Every one is optional so a minimal
 *  consumer can subscribe to only what it needs; BrokerClient never assumes a hook
 *  exists. These are the seam the existing peer.ts / session.ts code plugs into. */
export interface BrokerClientHooks {
  /** Deliver a received offer/answer/ICE to the local RTCPeerConnection. This is
   *  the inbound half of what the old rtc_offer/rtc_answer/rtc_ice frames did. */
  onSignal?(signal: RtcSignal): void;
  /** Apply the broker-minted ICE config (STUN + short-lived TURN) to the peer
   *  connection. `ttlSeconds` is when the TURN credential expires (re-dial after).
   *  Replaces the tailnet-implicit connectivity (architecture "Transport"). */
  onIceServers?(iceServers: IceServer[], ttlSeconds: number): void;
  /** The peer (the other device) is now present in the rendezvous — the offerer
   *  can begin negotiation. Fires on `joined{peerPresent:true}` or `peer-joined`. */
  onPeerPresent?(): void;
  /** The OTHER peer left the rendezvous (a `peer-left` frame). OUR socket is still fine:
   *  tear down the live PEER but keep the socket and rebuild when the peer returns. */
  onPeerLeft?(): void;
  /** OUR broker socket dropped (a non-auth close: network change, broker restart, idle
   *  timeout). Terminal for this client — the host should RECONNECT (build a new one). */
  onClosed?(): void;
  /** An actionable gate/auth/transport error. `code` is the broker's BrokerErrorCode
   *  (unauthorized / subscription_inactive / not_paired / turn_unavailable / …) or a
   *  synthetic code for a terminal close; `message` is user-facing copy (§16). */
  onError?(code: BrokerErrorCode, message: string): void;
  /** A webhook call (desktop only, protocol hooks.ts). Answer it with sendHookResult. */
  onHook?(call: HookCallFrame): void;
  /** Optional observability: every state transition. */
  onStateChange?(state: BrokerClientState): void;
}

/** Synthetic error code for a terminal close that carried no `error` frame (e.g. a
 *  bare 4403). Reuses the protocol's coarse codes so consumers match one set. */
const CLOSE_CODE_FOR: Record<number, BrokerErrorCode> = {
  [CLOSE_UNAUTHORIZED]: "unauthorized",
  [CLOSE_GATE_DENIED]: "bad_request",
};

export class BrokerClient {
  private state: BrokerClientState = "connecting";
  private readonly socket: SocketAdapter;
  private readonly hooks: BrokerClientHooks;
  /** Latches once we reach a terminal state so a trailing close/frame can't
   *  re-fire onError or move the machine backwards. */
  private terminal = false;
  /** The broker's `joined` said it takes webhook frames (protocol hooks.ts). */
  private takesHooks = false;

  constructor(socket: SocketAdapter, hooks: BrokerClientHooks = {}) {
    this.socket = socket;
    this.hooks = hooks;
    this.socket.onMessage((data) => this.handleMessage(data));
    this.socket.onClose((code, reason) => this.handleClose(code, reason));
  }

  /** Current lifecycle state (for the host UI / diagnostics). */
  get currentState(): BrokerClientState {
    return this.state;
  }

  /** Wrap a local offer/answer/ICE in a ClientFrame and send it to the broker,
   *  which relays it verbatim to the peer. This is the outbound half of the old
   *  rtc_offer/rtc_answer/rtc_ice send. No-op once terminal (nothing to relay). */
  sendSignal(signal: RtcSignal): void {
    if (this.terminal) return;
    this.socket.send(serializeClientFrame({ type: "signal", signal }));
  }

  /** Did the broker say it takes webhook frames (its `joined` carried `hooks`)?
   *  An older broker refuses them as bad frames, which ends the connection. */
  get brokerTakesHooks(): boolean {
    return this.takesHooks;
  }

  /** Desktop only: the hook ids this desktop answers, replacing the last list.
   *  Sent only to a broker that takes hooks. */
  sendHooks(ids: string[]): void {
    if (this.terminal || !this.takesHooks) return;
    this.socket.send(serializeClientFrame({ type: "hooks", ids }));
  }

  /** Desktop only: the answer to one webhook call. */
  sendHookResult(id: string, status: number): void {
    if (this.terminal || !this.takesHooks) return;
    this.socket.send(serializeClientFrame({ type: "hook-result", id, status }));
  }

  /** Stop the session locally (user closed the live view). Terminal + idempotent. */
  stop(): void {
    if (this.terminal) return;
    this.transition("closed");
    this.terminal = true;
    this.socket.close("client-stop");
  }

  private handleMessage(data: string): void {
    if (this.terminal) return;
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return; // ignore non-JSON noise; the broker only ever sends valid frames
    }
    const frame = parseServerFrame(raw);
    if (!frame) return; // malformed/unknown frame — drop, don't crash the client
    this.dispatch(frame);
  }

  private dispatch(frame: ServerFrame): void {
    switch (frame.type) {
      case "joined":
        // We are in the rendezvous. If the peer is already here, jump straight to
        // peer-present (the desktop that arrived second sees this).
        this.takesHooks = frame.hooks === true;
        this.transition("joined");
        if (frame.peerPresent) this.peerPresent();
        break;
      case "peer-joined":
        this.peerPresent();
        break;
      case "peer-left":
        // Peer dropped but the rendezvous is still open (it may rejoin). Fall back
        // to `joined`; the host tears its live session down via onPeerLeft.
        if (this.state === "peer-present") this.transition("joined");
        this.hooks.onPeerLeft?.();
        break;
      case "signal":
        this.hooks.onSignal?.(frame.signal);
        break;
      case "ice-servers":
        this.hooks.onIceServers?.(frame.iceServers, frame.ttlSeconds);
        break;
      case "error":
        this.fail(frame.code, frame.message);
        break;
      case "hook":
        this.hooks.onHook?.(frame);
        break;
      default: {
        const _exhaustive: never = frame;
        break;
      }
    }
  }

  private peerPresent(): void {
    if (this.state === "peer-present") return; // idempotent (joined+present then peer-joined)
    this.transition("peer-present");
    this.hooks.onPeerPresent?.();
  }

  private handleClose(code: number, reason: string): void {
    if (this.terminal) return;
    const errorCode = CLOSE_CODE_FOR[code];
    if (errorCode) {
      // A gate/auth close (4401/4403) with no preceding error frame — surface it as
      // a terminal error so the UI never silently stalls (constitution §16).
      this.fail(errorCode, reason || closeMessage(code));
      return;
    }
    // A non-auth close is a TRANSPORT DROP of OUR socket (network change like
    // wifi→cellular, broker restart, idle timeout). Latch terminal FIRST (so a host's
    // stop() in teardown is a safe no-op), then fire onClosed so the host RECONNECTS
    // (a fresh socket + peer). This is DISTINCT from onPeerLeft (the other peer left but
    // our socket is fine) — conflating them caused a network switch to silently die.
    this.transition("closed");
    this.terminal = true;
    this.hooks.onClosed?.();
  }

  /** Move to the error state, fire onError once, and latch terminal. Gate/auth
   *  errors are terminal by contract — there is no retry on the same socket. */
  private fail(code: BrokerErrorCode, message: string): void {
    if (this.terminal) return;
    this.terminal = true;
    this.transition("error");
    this.hooks.onError?.(code, message);
    this.socket.close("error");
  }

  private transition(next: BrokerClientState): void {
    if (this.state === next) return;
    this.state = next;
    this.hooks.onStateChange?.(next);
  }
}

/** Default user-facing copy for a terminal close with no broker `error` frame. */
function closeMessage(code: number): string {
  if (code === CLOSE_UNAUTHORIZED) {
    return "Authentication failed. Sign in on agentxos and try again.";
  }
  if (code === CLOSE_GATE_DENIED) {
    return "The broker refused the connection. Check your subscription and that this phone is paired to the desktop.";
  }
  return "The connection to the broker closed.";
}
