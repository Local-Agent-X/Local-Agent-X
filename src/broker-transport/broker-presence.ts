// BrokerPresence — keeps THIS desktop dialed into the broker so its paired phone can
// reach it. In the broker model the phone is the dialer and the desktop must be
// PRESENT in the rendezvous, waiting; this supervisor is that presence.
//
// A BrokerScreenDialer is single-use (one socket → one screen session → terminal). So
// the supervisor (re)builds a dialer: on start it dials, and whenever the current dialer
// closes (phone left, error, or a transport drop) it schedules a reconnect after a short
// backoff — giving "the phone can reconnect and get a fresh live session" without manual
// intervention. Stop tears everything down and cancels any pending reconnect.
//
// Pure over an injected dialer factory + timers, so the reconnect logic unit-tests
// offline (a fake dialer whose onClosed the test fires, a synchronous timer). The
// production factory wires the real ws socket + data-channel control (defaultDeps).

import { buildConnectUrl } from "./vendor/connect-url.js";
import type { BrokerErrorCode } from "./vendor/protocol.js";
import { openBrokerSocket } from "./ws-socket-adapter.js";
import { DataChannelControl } from "./control-channel.js";
import { ChatBridge } from "./chat-bridge.js";
import { openBrokerChatLoopback } from "./chat-loopback.js";
import { PhoneProjectionBridge } from "./phone-projection.js";
import { HttpTunnelBridge } from "./http-tunnel-bridge.js";
import { BrokerScreenDialer } from "./broker-screen-dialer.js";
import type { DialOutcome } from "./broker-dialer.js";
import type { SignalAuthenticator } from "./signal-auth.js";
import { getRuntimeConfig } from "../config.js";
import { createLogger } from "../logger.js";

const logger = createLogger("broker-transport.presence");

/** Base delay before re-dialing after a dialer closes. The supervisor grows this
 *  exponentially per consecutive fast failure (see backoffMs) so a broker outage can't
 *  turn into a 3-second retry storm; a dialer that held a real session resets it. */
export const DEFAULT_RECONNECT_MS = 3000;
/** Ceiling for the exponential reconnect backoff. During an outage the desktop settles
 *  at one dial per minute instead of ~20/min — the difference between a quiet broker and
 *  a self-inflicted request flood (and, without hibernation, a burned free-tier cap). */
export const MAX_RECONNECT_MS = 60_000;
const BACKOFF_FACTOR = 2;
/** A dialer the broker seated that stayed up at least this long met its peer / ran a real
 *  session, so the next drop is a normal reconnect, not an outage — reset the backoff to the
 *  base. One that was never seated failed, however long it hung. */
const STABLE_SESSION_MS = 10_000;
/** Suspension watchdog cadence, and the wall-clock gap between ticks that means the
 *  process was SUSPENDED (system sleep). Sleep kills the broker socket silently — no
 *  close event, keepalive offload keeps it LOOKING open — leaving a zombie presence
 *  the broker evicted long ago (live incident 2026-08-23: 6h zombie). On resume we
 *  drop the old dialer and re-dial immediately instead of trusting it. */
const SUSPEND_TICK_MS = 5_000;
const SUSPEND_GAP_MS = 60_000;

export interface BrokerPresenceConfig {
  /** Broker base URL (ws/wss), no /connect suffix. */
  brokerWsUrl: string;
  /** This desktop's own device id (the broker `device=`). */
  deviceId: string;
  /** The paired phone's device id (the broker `target=` we wait to meet). */
  pairedPhoneId: string;
  /** Read the current session bearer token fresh on each (re)dial, so a refreshed
   *  token is used after a re-login rather than a stale captured one. */
  getToken: () => string;
  /** Optional secondary rendezvous channel (e.g. "voice") — a SEPARATE Durable Object for
   *  the same pairing, so the voice peer never collides with the screen/chat peer. Omit
   *  for the main (screen/chat/apps) room. */
  channel?: string;
  /** The broker refused our credential terminally (dead/rotated token, revoked pairing).
   *  The supervisor has already STOPPED (no more re-dials — retrying a dead credential
   *  loops forever); the owner surfaces it (account page) and re-arms after re-login. */
  onAuthError?: (code: BrokerErrorCode) => void;
  /** Signs this desktop's offers and checks the phone's answers (signal-auth.ts). */
  signalAuth?: SignalAuthenticator;
}

/** A live dialer the supervisor can stop. The real BrokerScreenDialer satisfies it. */
export interface DialerHandle {
  stop(): void;
}

export interface BrokerPresenceDeps {
  /** Build + start a dialer for one rendezvous session. `onClosed` MUST be invoked
   *  when the dialer goes terminal so the supervisor can reconnect; `onAuthError` fires
   *  instead on a terminal broker auth refusal so the supervisor stops. */
  createDialer: (
    connectUrl: string,
    token: string,
    onClosed: (outcome: DialOutcome) => void,
    onAuthError: (code: BrokerErrorCode) => void,
  ) => DialerHandle;
  /** Base reconnect delay; the actual wait grows exponentially from here per consecutive
   *  fast failure, capped at MAX_RECONNECT_MS. */
  reconnectMs: number;
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  /** Repeating-timer pair for the suspension watchdog. OPTIONAL: absent → watchdog off
   *  (unit harnesses that don't care about it stay simple). Production supplies the
   *  real setInterval/clearInterval. */
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
  /** Clock for measuring how long a dialer stayed up (to decide reset-vs-grow). */
  now: () => number;
  /** Jitter source in [0, 1). Injected so the spread is deterministic under test. */
  random: () => number;
}

export class BrokerPresence {
  private readonly config: BrokerPresenceConfig;
  private readonly deps: BrokerPresenceDeps;
  private current: DialerHandle | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private stopped = false;
  /** Consecutive fast-failure count; drives the exponential backoff. Reset to 0 when a
   *  dialer held a stable session, so a real reconnect is fast and only an outage backs off. */
  private attempt = 0;
  private dialStartedAt = 0;

  constructor(config: BrokerPresenceConfig, deps: BrokerPresenceDeps) {
    this.config = config;
    this.deps = deps;
  }

  /** Begin maintaining presence: dial now, reconnect on every close until stopped. */
  start(): void {
    if (this.stopped) return;
    this.startSuspendWatchdog();
    this.dial();
  }

  /** Stop maintaining presence: cancel any pending reconnect + stop the live dialer. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      this.deps.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdog !== null) {
      this.deps.clearIntervalFn?.(this.watchdog);
      this.watchdog = null;
    }
    this.current?.stop();
    this.current = null;
  }

  /** Detect system sleep by wall-clock gaps between ticks. On resume, the current
   *  dialer's socket is presumed dead even though it looks open (sleep kills it with
   *  no close event) — drop it and re-dial NOW rather than waiting on a heartbeat. */
  private startSuspendWatchdog(): void {
    if (!this.deps.setIntervalFn || this.watchdog !== null) return;
    this.lastTick = this.deps.now();
    this.watchdog = this.deps.setIntervalFn(() => {
      const now = this.deps.now();
      const gap = now - this.lastTick;
      this.lastTick = now;
      if (gap < SUSPEND_GAP_MS || this.stopped) return;
      logger.warn(
        `[broker-transport] presence: ${Math.round(gap / 1000)}s wall-clock gap (system slept) — dropping the zombie socket and re-dialing`,
      );
      this.redialNow();
    }, SUSPEND_TICK_MS);
    (this.watchdog as { unref?: () => void }).unref?.();
  }

  /** Drop the (presumed dead) dialer + any pending backoff and dial immediately. */
  private redialNow(): void {
    if (this.stopped) return;
    if (this.current !== null) {
      const dead = this.current;
      this.current = null; // detach FIRST so its onClosed is ignored as stale
      dead.stop();
    }
    if (this.reconnectTimer !== null) {
      this.deps.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.dial();
  }

  private dial(): void {
    if (this.stopped) return;
    const token = this.config.getToken();
    if (!token) {
      // No token (signed out / expired) — don't dial; a re-login + restart re-arms us.
      logger.warn("[broker-transport] presence: no session token, not dialing");
      return;
    }
    const connectUrl = buildConnectUrl({
      brokerWsUrl: this.config.brokerWsUrl,
      role: "desktop",
      target: this.config.pairedPhoneId,
      device: this.config.deviceId,
      token,
      ...(this.config.channel ? { channel: this.config.channel } : {}),
    });
    const room = this.config.channel ? ` [${this.config.channel}]` : "";
    logger.info(`[broker-transport] presence: dialing broker as desktop ${this.config.deviceId}${room}`);
    this.dialStartedAt = this.deps.now();
    // Callbacks are identity-guarded: after redialNow() replaces a zombie dialer, the
    // OLD one's (possibly late/async) close must not clobber the fresh dialer's state.
    const handle = this.deps.createDialer(
      connectUrl,
      token,
      (outcome) => this.onDialerClosed(handle, outcome),
      (code) => this.onDialerAuthError(handle, code),
    );
    this.current = handle;
  }

  /** The broker refused our credential terminally: STOP (a re-dial with the same dead
   *  token/pairing just loops forever, quietly) and let the owner surface it. A later
   *  re-login re-arms presence via the account manager's onPaired hook. */
  private onDialerAuthError(which: DialerHandle, code: BrokerErrorCode): void {
    if (this.stopped || (this.current !== null && this.current !== which)) return; // stale dialer's ghost
    this.current = null; // the dialer already tore itself down
    logger.warn(`[broker-transport] presence: broker refused our session (${code}) — stopping until re-login`);
    this.stop();
    this.config.onAuthError?.(code);
  }

  private onDialerClosed(which: DialerHandle, outcome: DialOutcome): void {
    if (this.current !== null && this.current !== which) return; // stale dialer's ghost close
    this.current = null;
    if (this.stopped) return;
    // A dialer that ran a real session (peer met, stream/voice flowed) resets the backoff so
    // the next reconnect is immediate; a fast failure (broker 500, instant refusal) grows it,
    // and so does a dial dropped at the join deadline, which hung but never reached the room.
    const upMs = this.deps.now() - this.dialStartedAt;
    if (outcome.joined && upMs >= STABLE_SESSION_MS) this.attempt = 0;
    this.attempt += 1;
    const delay = this.backoffMs();
    logger.info(`[broker-transport] presence: reconnect attempt ${this.attempt} in ${delay}ms`);
    this.reconnectTimer = this.deps.setTimer(() => {
      this.reconnectTimer = null;
      this.dial();
    }, delay);
  }

  /** Exponential backoff from the base, capped, with ±25% jitter so a recovering broker
   *  doesn't get a synchronized reconnect stampede from every desktop at once. */
  private backoffMs(): number {
    const capped = Math.min(MAX_RECONNECT_MS, this.deps.reconnectMs * BACKOFF_FACTOR ** (this.attempt - 1));
    return Math.round(capped * (0.75 + 0.5 * this.deps.random()));
  }
}

/** Production deps: build a real ws-backed dialer with a data-channel control path. */
export function defaultPresenceDeps(pairedPhoneId: string, signalAuth?: SignalAuthenticator): BrokerPresenceDeps {
  return {
    createDialer: (connectUrl, token, onClosed, onAuthError) => {
      const socket = openBrokerSocket(connectUrl, token);
      const control = new DataChannelControl();
      const chat = new ChatBridge({
        openLoopback: () => {
          const cfg = getRuntimeConfig();
          return openBrokerChatLoopback(cfg.port, cfg.authToken);
        },
      });
      // A separate channel carries a closed read-only projection; it never inherits
      // operator chat frames or the HTTP tunnel's path-based capabilities.
      const projection = new PhoneProjectionBridge({ pairedPhoneId });
      // Device REST (app list / sessions / settings) tunnels to the desktop's own loopback,
      // device-scoped (the HttpTunnelBridge enforces the same allowlist a tailnet device had).
      const http = new HttpTunnelBridge({
        loopback: () => {
          const cfg = getRuntimeConfig();
          return { origin: `http://127.0.0.1:${cfg.port}`, token: cfg.authToken };
        },
      });
      return new BrokerScreenDialer({ socket, control, chat, http, projection, onClosed, onAuthError, answersHooks: true, ...(signalAuth ? { signalAuth } : {}) });
    },
    reconnectMs: DEFAULT_RECONNECT_MS,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (timer) => clearTimeout(timer),
    setIntervalFn: (fn, ms) => setInterval(fn, ms),
    clearIntervalFn: (timer) => clearInterval(timer),
    now: () => Date.now(),
    random: () => Math.random(),
  };
}

/** Construct + start a desktop broker presence from config. Returns it for shutdown. */
export function startBrokerPresence(config: BrokerPresenceConfig): BrokerPresence {
  const presence = new BrokerPresence(config, defaultPresenceDeps(config.pairedPhoneId, config.signalAuth));
  presence.start();
  return presence;
}
