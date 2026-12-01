// BrokerDialer — the shared desktop-side rendezvous lifecycle that BrokerScreenDialer and
// BrokerVoiceDialer both drive. It owns the broker state machine that is IDENTICAL across
// the two: wait for the phone to be present AND ICE config (or a grace window) → start;
// route inbound answer/ice signals; ignore an inbound offer (the desktop is the offerer);
// rebuild on peer-left while KEEPING the socket; tear down on socket-close / error / stop.
//
// It deliberately shares CODE, not STATE: each subclass is its own instance with its own
// BrokerClient / socket / peer, so the voice and screen connections stay fully independent
// — a drop on one never touches the other. Subclasses fill in only the payload: what to do
// on start (build a peer + offer, or synthesize a session start), how to apply an inbound
// answer / ice, what to drop on rebuild, and what to close on teardown.

import { BrokerClient } from "./vendor/broker-client.js";
import type { BrokerErrorCode, IceServer, RtcSignal, SignalAuth } from "./vendor/protocol.js";
import { ICE_GRACE_MS } from "./vendor/protocol.js";
import type { SocketAdapter } from "./vendor/socket-adapter.js";
import { iceSignal, type DialerIceCandidate } from "./ice-signal.js";
import type { SignalAuthenticator } from "./signal-auth.js";
import { addHookSender, answerHookCall } from "./hook-bridge.js";
import { createLogger } from "../logger.js";

const logger = createLogger("broker-transport.dialer");

/** How long a dial may go without the broker's `joined` frame before it is dropped as stuck.
 *  The broker sends `joined` the moment it seats us in the room — after its sign-in and
 *  pairing checks, plus a TURN mint when the phone is already there — normally well under a
 *  second. A dial without it is in no room the phone can reach, and nothing else on this path
 *  notices: `ws` sets no handshake timeout, and the socket heartbeat only starts once the
 *  socket opens. Live incident 2026-11-20: after a broker drop both re-dials hung unseated
 *  for 2.5 hours, silently, while every phone attempt found no desktop. */
export const JOIN_DEADLINE_MS = 20_000;

/** How a dialer ended, for the presence supervisor's backoff. */
export interface DialOutcome {
  /** The broker seated this dial in the room. A dial that never was failed, however long
   *  it hung, and must not reset the backoff. */
  joined: boolean;
}

/** Broker refusals no reconnect can fix — the CREDENTIAL is the problem (dead/rotated
 *  session token, revoked pairing, lapsed entitlement). Retrying with the same one just
 *  loops quietly forever while the account UI still says Connected. Mirrors the phone's
 *  TERMINAL_AUTH_CODES (screen-broker-dialer.ts in agentxos-mobile). */
const TERMINAL_AUTH_CODES = new Set<BrokerErrorCode>([
  "unauthorized",
  "not_paired",
  "not_entitled",
  "subscription_inactive",
]);


/** An IceServer's urls field is a single string or a list; normalize to a list. */
function urlsOf(server: IceServer): string[] {
  return typeof server.urls === "string" ? [server.urls] : server.urls;
}

/** How many entries can RELAY (turn:/turns:). A relay is the only ICE path that works
 *  when a peer is behind CGNAT — a phone on cellular — so STUN-only ICE is not merely
 *  slower there, it cannot connect at all. */
function relayCount(servers: IceServer[]): number {
  return servers.filter((s) => urlsOf(s).some((u) => /^turns?:/i.test(u))).length;
}

/** An inbound remote ICE candidate, normalized from the broker's ice signal — the shape
 *  both the voice peer and the screen session consume. */
export interface RemoteIceCandidate {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export interface BrokerDialerOptions {
  /** Fires ONCE when this dialer goes terminal (socket close, error, stop, or no `joined`
   *  by the deadline) — the presence supervisor uses it to schedule a reconnect. A dialer
   *  is single-use. */
  onClosed?: (outcome: DialOutcome) => void;
  /** Fires INSTEAD of onClosed when the broker refuses with a terminal auth/gate code:
   *  the supervisor must STOP reconnecting and surface it, not loop on a dead credential.
   *  Omitted → those errors fall through to onClosed (legacy reconnect behavior). */
  onAuthError?: (code: BrokerErrorCode) => void;
  /** Disambiguates log lines between the voice and screen dialers (e.g. "voice "). */
  logLabel?: string;
  /** Signs every offer and checks every answer against the paired phone's key
   *  (signal-auth.ts). Omitted → offers go unsigned and answers apply unchecked. */
  signalAuth?: SignalAuthenticator;
  /** This is the pairing's main connection, which answers webhooks (hook-bridge.ts).
   *  A secondary room (voice) never does: the broker refuses hooks from one. */
  answersHooks?: boolean;
}

export abstract class BrokerDialer {
  private client!: BrokerClient;
  private readonly onClosedCb: ((outcome: DialOutcome) => void) | undefined;
  private readonly onAuthErrorCb: ((code: BrokerErrorCode) => void) | undefined;
  /** Set when the terminal path was a broker auth refusal — routes teardown's final
   *  callback to onAuthError instead of onClosed. */
  private authCode: BrokerErrorCode | null = null;
  private readonly logLabel: string;
  private readonly signalAuth: SignalAuthenticator | undefined;
  private readonly answersHooks: boolean;
  /** Stops sending the hook list; set once the broker said it takes hooks. */
  private stopHookSender: (() => void) | null = null;
  /** The offer the current peer sent; an answer is checked against it. */
  private lastOfferSdp: string | null = null;

  /** Latest broker-minted ICE config — readable by subclasses when they start the peer. */
  protected iceServers: IceServer[] = [];
  /** True once a terminal teardown has run; subclass hooks read it to drop late work. */
  protected stopped = false;

  private peerPresent = false;
  private started = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set once the broker seats this dial (`joined`); until then the join deadline runs. */
  private joined = false;
  private joinTimer: ReturnType<typeof setTimeout> | null = null;
  /** Local candidates the peer found before its offer went out. The phone rejects a
   *  candidate that arrives ahead of the offer (no remote description yet), so it never
   *  learns our addresses: invisible on Wi-Fi, where our checks reach it directly, fatal
   *  on cellular, where nothing gets through unless it knows us (field 2026-10-13). */
  private offerSent = false;
  private heldIce: DialerIceCandidate[] = [];

  constructor(opts: BrokerDialerOptions = {}) {
    this.onClosedCb = opts.onClosed;
    this.onAuthErrorCb = opts.onAuthError;
    this.logLabel = opts.logLabel ?? "";
    this.signalAuth = opts.signalAuth;
    this.answersHooks = opts.answersHooks === true;
  }

  /** Wire the broker socket. Subclasses MUST call this LAST in their constructor, after
   *  their payload (peer / session / channels) is built — so a socket event never fires
   *  into a half-constructed subclass. */
  protected wireBroker(socket: SocketAdapter): void {
    this.client = new BrokerClient(socket, {
      onPeerPresent: () => this.onPeerPresent(),
      onSignal: (signal) => this.onSignal(signal),
      onIceServers: (servers) => this.onIceServers(servers),
      // Phone left (or the broker re-fired our lifecycle on its reconnect): rebuild the
      // payload, KEEP the socket. A dropped OWN socket is onClosed → full teardown. The
      // broker evicts any stale slot so re-dials never role_taken.
      onPeerLeft: () => this.onPeerLeft(),
      onClosed: () => this.teardown(),
      onError: (code, message) => {
        logger.warn(`[broker-transport] ${this.logLabel}broker error (${code}): ${message}`);
        // A terminal auth/gate refusal (dead token, revoked pairing) routes to onAuthError
        // so the supervisor stops + surfaces it instead of quietly re-dialing forever;
        // transient errors (no_peer, turn_unavailable, …) stay on the reconnect path.
        if (TERMINAL_AUTH_CODES.has(code) && this.onAuthErrorCb) this.authCode = code;
        this.teardown();
      },
      onStateChange: (state) => {
        if (state === "joined" || state === "peer-present") this.onJoined();
        this.startHookSender();
      },
      // A webhook call (hook-bridge.ts): answered in-process, never as an HTTP request.
      onHook: (call) => { if (this.answersHooks) this.client.sendHookResult(call.id, answerHookCall(call)); },
    });
    this.joinTimer = setTimeout(() => {
      this.joinTimer = null;
      if (this.joined || this.stopped) return;
      logger.warn(
        `[broker-transport] ${this.logLabel}no "joined" from the broker ${JOIN_DEADLINE_MS / 1000}s after dialing — dropping the stuck dial and re-dialing`,
      );
      this.teardown();
    }, JOIN_DEADLINE_MS);
    this.joinTimer.unref?.();
  }

  private onJoined(): void {
    if (this.joined || this.stopped) return;
    this.joined = true;
    this.clearJoinTimer();
    logger.info(`[broker-transport] ${this.logLabel}joined the broker room`);
  }

  /** Stop locally (presence shutdown / app exit). Idempotent. */
  stop(): void {
    this.teardown();
  }

  // ── outbound helpers for subclasses ──────────────────────────────────────────────

  protected sendOffer(sdp: string): void {
    if (this.stopped) return;
    const auth = this.signalAuth?.signOffer(sdp);
    this.client.sendSignal(auth ? { kind: "offer", sdp, auth } : { kind: "offer", sdp });
    this.lastOfferSdp = sdp;
    this.offerSent = true;
    const held = this.heldIce;
    this.heldIce = [];
    for (const candidate of held) this.client.sendSignal(iceSignal(candidate));
  }

  /** Trickle a local candidate — never ahead of this peer's offer. */
  protected sendIce(candidate: DialerIceCandidate): void {
    if (this.stopped) return;
    if (!this.offerSent) {
      this.heldIce.push(candidate);
      return;
    }
    this.client.sendSignal(iceSignal(candidate));
  }

  // ── shared inbound lifecycle ─────────────────────────────────────────────────────

  private onPeerPresent(): void {
    this.peerPresent = true;
    logger.info(`[broker-transport] ${this.logLabel}peer present — waiting for ice-servers`);
    this.maybeStart();
    // Arm a fallback so a TURN-less broker (no ice-servers frame) still starts.
    if (!this.started && this.graceTimer === null) {
      this.graceTimer = setTimeout(() => {
        this.graceTimer = null;
        logger.warn(`[broker-transport] ${this.logLabel}no ice-servers within ${ICE_GRACE_MS}ms — STUN/host-only`);
        this.maybeStart(true);
      }, ICE_GRACE_MS);
    }
  }

  private onIceServers(servers: IceServer[]): void {
    const hadRelay = relayCount(this.iceServers) > 0;
    // Refill BEFORE any rebuild: getIceServers is a live getter the session reads when
    // it constructs the peer, so the new servers must already be in place.
    this.iceServers = servers;
    const relay = relayCount(servers);
    // Log the shape, never the short-lived credential.
    logger.info(
      `[broker-transport] ${this.logLabel}ice-servers: ${servers.length} server(s), ${relay} relay-capable`,
    );
    if (relay === 0) {
      logger.warn(
        `[broker-transport] ${this.logLabel}no TURN relay in ice-servers — direct P2P only; this fails on cellular/CGNAT`,
      );
    }
    // Late relay: the grace window already force-started us host/STUN-only, which cannot
    // traverse CGNAT. Rebuild on the relay rather than stranding the session for its whole
    // life — this is the same rebuild peer-left performs, so the phone already handles it.
    // Only when we gained relay we did not have: a re-mint of an equivalent set (TTL
    // refresh) must not churn a healthy peer.
    if (this.started && !hadRelay && relay > 0) {
      logger.warn(
        `[broker-transport] ${this.logLabel}relay arrived after a host/STUN-only start — rebuilding the peer on it`,
      );
      this.onRebuild();
      this.started = false;
    }
    this.maybeStart();
  }

  /** Start once the phone is present AND we have ICE (or the grace window elapsed).
   *  Synchronous on purpose: a synchronous onStart (the screen path) must take effect
   *  within the delivering call. An async onStart (the voice peer build) runs detached,
   *  with its failure routed to teardown. */
  private maybeStart(force = false): void {
    if (this.started || this.stopped || !this.peerPresent) return;
    if (this.iceServers.length === 0 && !force) return;
    this.started = true;
    this.clearGrace();
    // A new peer: its candidates wait for its own offer.
    this.offerSent = false;
    this.lastOfferSdp = null;
    this.heldIce = [];
    try {
      const result = this.onStart();
      if (result) result.catch((e: unknown) => this.failStart(e));
    } catch (e) {
      this.failStart(e);
    }
  }

  private failStart(e: unknown): void {
    logger.error(`[broker-transport] ${this.logLabel}start failed: ${(e as Error).message}`);
    this.teardown();
  }

  private onSignal(signal: RtcSignal): void {
    if (this.stopped) return;
    switch (signal.kind) {
      case "answer":
        if (this.answerAllowed(signal.sdp, signal.auth)) this.onAnswer(signal.sdp);
        break;
      case "ice":
        this.onRemoteIce({ candidate: signal.candidate, sdpMid: signal.sdpMid, sdpMLineIndex: signal.sdpMLineIndex });
        break;
      case "offer":
        // Desktop is the offerer; an inbound offer is a protocol error — ignore it rather
        // than answering our own role.
        logger.warn(`[broker-transport] ${this.logLabel}ignoring unexpected inbound offer (desktop is the offerer)`);
        break;
      default: {
        const _exhaustive: never = signal;
        break;
      }
    }
  }

  /** An answer reaches the peer only if it answers our offer and, for a pinned pairing,
   *  is signed by the phone's key. A refused answer ends this dialer: the presence
   *  supervisor re-dials with backoff, and the account page says why. */
  private answerAllowed(sdp: string, auth: SignalAuth | undefined): boolean {
    if (!this.signalAuth) return true;
    if (this.lastOfferSdp === null) {
      logger.warn(`[broker-transport] ${this.logLabel}ignoring an answer with no offer out`);
      return false;
    }
    if (this.signalAuth.checkAnswer(this.lastOfferSdp, sdp, auth)) return true;
    this.teardown();
    return false;
  }

  /** Phone left the rendezvous (genuinely left, or reconnected → the broker re-fired our
   *  lifecycle): drop the stale payload + reset so the following peer-present rebuilds on
   *  the re-minted ICE. KEEP the socket (a dropped socket is the separate teardown path).
   *
   *  Runs even when nothing started yet. A phone that switches Wi-Fi↔cellular leaves
   *  DURING the ICE grace window; leaving that timer armed force-starts a session with
   *  no peer, which latches `started` — and because both start paths are gated on
   *  `!started`, every subsequent rejoin is then silently ignored until LAX restarts. */
  private onPeerLeft(): void {
    if (this.stopped) return;
    this.clearGrace();
    this.peerPresent = false;
    this.iceServers = []; // the broker's re-mint refills this before we rebuild
    if (!this.started) return;
    this.onRebuild();
    this.started = false;
  }

  /** Once the broker has said it takes hooks: send the list now and on every change. */
  private startHookSender(): void {
    if (!this.answersHooks || this.stopHookSender || this.stopped || !this.client.brokerTakesHooks) return;
    this.stopHookSender = addHookSender((ids) => this.client.sendHooks(ids));
  }

  protected teardown(): void {
    this.stopHookSender?.();
    this.stopHookSender = null;
    if (this.stopped) return;
    this.stopped = true;
    this.clearGrace();
    this.clearJoinTimer();
    // Close the broker rendezvous socket on EVERY terminal path. Otherwise the broker keeps
    // holding this desktop's slot and the presence supervisor's reconnect loops forever on
    // `role_taken`. client.stop() is idempotent, so a path where it already closed is safe.
    this.client.stop();
    this.onTeardown();
    if (this.authCode !== null && this.onAuthErrorCb) this.onAuthErrorCb(this.authCode);
    else this.onClosedCb?.({ joined: this.joined });
  }

  private clearGrace(): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private clearJoinTimer(): void {
    if (this.joinTimer !== null) {
      clearTimeout(this.joinTimer);
      this.joinTimer = null;
    }
  }

  // ── payload hooks the subclass fills in ──────────────────────────────────────────

  /** Begin the session: build the peer + send the offer (voice), or synthesize the session
   *  start (screen). Return a promise to have a failure routed to teardown. */
  protected abstract onStart(): void | Promise<void>;
  /** Apply an inbound SDP answer to the payload. */
  protected abstract onAnswer(sdp: string): void;
  /** Apply an inbound remote ICE candidate to the payload. */
  protected abstract onRemoteIce(candidate: RemoteIceCandidate): void;
  /** Drop the stale peer / session on a phone reconnect (the socket is kept). */
  protected abstract onRebuild(): void;
  /** Close the payload (peer / session + channels) on terminal teardown. */
  protected abstract onTeardown(): void;
}
