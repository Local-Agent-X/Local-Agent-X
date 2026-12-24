import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  BrokerPresence,
  DEFAULT_RECONNECT_MS,
  MAX_RECONNECT_MS,
  startBrokerPresence,
  type BrokerPresenceDeps,
  type DialerHandle,
} from "./broker-presence.js";
import { createSignalAuthenticator, verifySignature, REFUSED_ANSWER_MESSAGE } from "./signal-auth.js";
import { signalAuthMessage, type SignalAuth } from "./vendor/index.js";
import type { AccountState } from "./account/storage.js";

/** What the production dialer opened: broker sockets and phone peers, all stand-ins. */
const opened = vi.hoisted(() => ({
  sockets: [] as Array<{
    sent: string[];
    closed: boolean;
    deliver: (frame: unknown) => void;
  }>,
  peers: [] as Array<{ remoteAnswers: string[]; closed: boolean }>,
}));

// The whole module is replaced, so nothing here can open a WebSocket to a broker.
vi.mock("./ws-socket-adapter.js", () => ({
  openBrokerSocket: () => {
    let onMessage: (text: string) => void = () => {};
    const socket = {
      sent: [] as string[],
      closed: false,
      deliver: (frame: unknown) => onMessage(JSON.stringify(frame)),
      send: (text: string) => { socket.sent.push(text); },
      close: () => { socket.closed = true; },
      onMessage: (handler: (text: string) => void) => { onMessage = handler; },
      onClose: () => {},
    };
    opened.sockets.push(socket);
    return socket;
  },
}));

// The one place the screen session makes a WebRTC peer connection.
vi.mock("../screen-stream/peer.js", () => ({
  ScreenPeer: {
    create: async () => {
      const peer = {
        remoteAnswers: [] as string[],
        closed: false,
        onStreamReport: () => {},
        onKeyframeRequest: () => {},
        createOffer: async () => "DESKTOP_OFFER",
        applyAnswer: async (sdp: string) => { peer.remoteAnswers.push(sdp); },
        close: async () => { peer.closed = true; },
      };
      opened.peers.push(peer);
      return peer;
    },
  },
}));

/** A wall-clock jump comfortably past SUSPEND_GAP_MS (60s) — "the machine slept". */
const SUSPEND_TEST_GAP_MS = 900_000;

interface FakeDialer extends DialerHandle {
  connectUrl: string;
  stopped: boolean;
  /** Close the dialer; `joined` says whether the broker ever seated it (default: it did). */
  fireClosed: (joined?: boolean) => void;
  fireAuthError: (code: "unauthorized") => void;
}

function harness(token = "tok", random: () => number = () => 0.5) {
  const dialers: FakeDialer[] = [];
  const authErrors: string[] = [];
  let timerFn: (() => void) | null = null;
  let lastDelay = 0;
  let clock = 0; // tests advance this to simulate dialer uptime
  let watchdogFn: (() => void) | null = null;
  const deps: BrokerPresenceDeps = {
    createDialer: (connectUrl, _token, onClosed, onAuthError) => {
      const d: FakeDialer = {
        connectUrl,
        stopped: false,
        stop: () => { d.stopped = true; },
        fireClosed: (joined = true) => onClosed({ joined }),
        fireAuthError: onAuthError,
      };
      dialers.push(d);
      return d;
    },
    reconnectMs: 3000,
    setTimer: (fn, ms) => {
      timerFn = fn;
      lastDelay = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      timerFn = null;
    },
    setIntervalFn: (fn) => {
      watchdogFn = fn;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: () => {
      watchdogFn = null;
    },
    now: () => clock,
    random, // default 0.5 → no jitter: backoff lands exactly on the capped base*factor^n
  };
  const presence = new BrokerPresence(
    {
      brokerWsUrl: "wss://broker.agentxos.ai",
      deviceId: "desk-1",
      pairedPhoneId: "phone-9",
      getToken: () => token,
      onAuthError: (code) => authErrors.push(code),
    },
    deps,
  );
  return {
    presence,
    dialers,
    authErrors,
    runTimer: () => timerFn?.(),
    hasTimer: () => timerFn !== null,
    lastDelay: () => lastDelay,
    advance: (ms: number) => { clock += ms; },
    tickWatchdog: () => watchdogFn?.(),
    hasWatchdog: () => watchdogFn !== null,
  };
}

describe("BrokerPresence", () => {
  it("dials the broker as the desktop with the right role/target/device on start", () => {
    const { presence, dialers } = harness();
    presence.start();
    expect(dialers).toHaveLength(1);
    const u = new URL(dialers[0].connectUrl);
    expect(u.searchParams.get("role")).toBe("desktop");
    expect(u.searchParams.get("target")).toBe("phone-9");
    expect(u.searchParams.get("device")).toBe("desk-1");
    expect(u.searchParams.get("token")).toBe("tok");
  });

  it("reconnects (new dialer) after the current one closes", () => {
    const { presence, dialers, runTimer } = harness();
    presence.start();
    dialers[0].fireClosed(); // phone left / transport drop
    expect(dialers).toHaveLength(1); // not immediate — scheduled
    runTimer();
    expect(dialers).toHaveLength(2); // re-dialed
  });

  it("stop() cancels a pending reconnect and stops the live dialer", () => {
    const { presence, dialers, runTimer, hasTimer } = harness();
    presence.start();
    presence.stop();
    expect(dialers[0].stopped).toBe(true);
    // A close after stop must NOT schedule a reconnect.
    dialers[0].fireClosed();
    expect(hasTimer()).toBe(false);
    runTimer(); // no-op
    expect(dialers).toHaveLength(1);
  });

  it("does not dial when there is no token (signed out / expired)", () => {
    const { presence, dialers } = harness("");
    presence.start();
    expect(dialers).toHaveLength(0);
  });

  it("grows the reconnect delay exponentially on consecutive fast failures, capped", () => {
    const h = harness();
    h.presence.start();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      h.dialers.at(-1)!.fireClosed(); // fast fail — no uptime advanced (outage/500 loop)
      delays.push(h.lastDelay());
      h.runTimer(); // re-dial
    }
    expect(delays).toEqual([3000, 6000, 12000, 24000, 48000, MAX_RECONNECT_MS]);
  });

  it("resets the backoff after a dialer held a stable session", () => {
    const h = harness();
    h.presence.start();
    h.dialers.at(-1)!.fireClosed(); // attempt 1
    h.runTimer();
    h.dialers.at(-1)!.fireClosed(); // attempt 2
    expect(h.lastDelay()).toBe(6000);
    h.runTimer();
    h.advance(15_000); // the new dialer ran a real session before dropping
    h.dialers.at(-1)!.fireClosed();
    expect(h.lastDelay()).toBe(3000); // reset → base, not 12000
  });

  it("keeps backing off when a dial hung until the join deadline without being seated", () => {
    // A stuck dial is dropped at the dialer's join deadline (20 s). That is longer than
    // the stable-session window, but it never reached the room, so it is a failure: a
    // broker that keeps stalling must settle at one dial a minute, not one every ~23 s.
    const h = harness();
    h.presence.start();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      h.advance(20_000);
      h.dialers.at(-1)!.fireClosed(false);
      delays.push(h.lastDelay());
      h.runTimer();
    }
    expect(delays).toEqual([3000, 6000, 12000, 24000, 48000, MAX_RECONNECT_MS]);
  });

  it("re-dials immediately after a system-sleep gap (the zombie-socket incident)", () => {
    // Live incident 2026-08-23: sleep killed the broker socket SILENTLY (no close
    // event — keepalive offload kept it looking open), so the desktop held a zombie
    // presence for 6 hours while the phone waited for a desktop that never came.
    // The watchdog detects the wall-clock gap on resume and force-re-dials.
    const h = harness();
    h.presence.start();
    expect(h.dialers).toHaveLength(1);

    h.advance(SUSPEND_TEST_GAP_MS); // the machine slept 15 minutes
    h.tickWatchdog();
    expect(h.dialers[0].stopped).toBe(true); // zombie dropped
    expect(h.dialers).toHaveLength(2); // fresh dial, immediately (no backoff wait)

    // The zombie's LATE close (async teardown) must not clobber the fresh dialer.
    h.dialers[0].fireClosed();
    expect(h.dialers).toHaveLength(2); // ignored — no extra reconnect scheduled
    expect(h.hasTimer()).toBe(false);
  });

  it("watchdog ticks without a sleep gap leave a healthy dialer alone", () => {
    const h = harness();
    h.presence.start();
    h.advance(5000); // normal tick cadence
    h.tickWatchdog();
    h.advance(5000);
    h.tickWatchdog();
    expect(h.dialers).toHaveLength(1);
    expect(h.dialers[0].stopped).toBe(false);
  });

  it("stop() also stops the suspension watchdog", () => {
    const h = harness();
    h.presence.start();
    expect(h.hasWatchdog()).toBe(true);
    h.presence.stop();
    expect(h.hasWatchdog()).toBe(false);
  });

  it("STOPS on a terminal auth refusal (no reconnect) and surfaces the code to the owner", () => {
    // The bug: a dead/rotated session token failed every dial with `unauthorized`, and
    // the supervisor re-dialed forever (quietly, capped at 60s) while the account page
    // said Connected. A terminal refusal must stop the loop and tell the owner.
    const h = harness();
    h.presence.start();
    h.dialers[0].fireAuthError("unauthorized");
    expect(h.authErrors).toEqual(["unauthorized"]);
    expect(h.hasTimer()).toBe(false); // no reconnect scheduled
    h.runTimer(); // no-op
    expect(h.dialers).toHaveLength(1); // never re-dialed
  });

  it("jitters the backoff so a recovering broker avoids a synchronized reconnect stampede", () => {
    const low = harness("tok", () => 0); // 0.75x of base
    low.presence.start();
    low.dialers.at(-1)!.fireClosed();
    expect(low.lastDelay()).toBe(2250);

    const high = harness("tok", () => 0.999); // ~1.25x of base
    high.presence.start();
    high.dialers.at(-1)!.fireClosed();
    expect(high.lastDelay()).toBeGreaterThan(3000);
    expect(high.lastDelay()).toBeLessThanOrEqual(3750);
  });
});

// The broker relays the phone's answer and is not trusted with it. These run the
// production dialer startBrokerPresence builds, so the check has to be wired into it.
describe("startBrokerPresence: who may answer the main connection", () => {
  interface SigningKey { raw: string; priv: KeyObject }
  function newKey(): SigningKey {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    return { raw: publicKey.export({ format: "jwk" }).x as string, priv: privateKey };
  }
  const signWith = (key: SigningKey, message: string): string =>
    sign(null, Buffer.from(message, "utf8"), key.priv).toString("base64url");

  const desktop = newKey();
  const phone = newKey();
  const devices = { desktopDeviceId: "desk-1", phoneDeviceId: "phone-9" };

  function answerSignedBy(key: SigningKey, answerSdp: string): SignalAuth {
    return { sig: signWith(key, signalAuthMessage({ kind: "answer", ...devices, offerSdp: "DESKTOP_OFFER", answerSdp })) };
  }

  let presence: BrokerPresence | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    opened.sockets.length = 0;
    opened.peers.length = 0;
  });
  afterEach(() => {
    presence?.stop();
    presence = null;
    vi.useRealTimers();
  });

  /** A desktop pinned to `phone`, in the room with a peer and its offer sent. */
  async function offeredToPhone() {
    let state: AccountState = {
      email: "a@b.co",
      sessionToken: "tok",
      deviceId: devices.desktopDeviceId,
      pairedPhoneId: devices.phoneDeviceId,
      pinnedPhone: { deviceId: devices.phoneDeviceId, key: phone.raw },
    };
    const refused: string[] = [];
    presence = startBrokerPresence({
      brokerWsUrl: "wss://broker.invalid",
      deviceId: devices.desktopDeviceId,
      pairedPhoneId: devices.phoneDeviceId,
      getToken: () => state.sessionToken,
      signalAuth: createSignalAuthenticator({
        loadState: () => state,
        updateState: (patch) => (state = { ...state, ...patch }),
        sign: (message) => signWith(desktop, message),
        onRefused: (message) => refused.push(message),
      }),
    });
    const socket = opened.sockets[0];
    socket.deliver({ type: "joined", role: "desktop", peerPresent: true });
    socket.deliver({ type: "ice-servers", iceServers: [{ urls: "stun:stun.invalid" }], ttlSeconds: 300 });
    await vi.advanceTimersByTimeAsync(0);
    const offer = socket.sent.map((text) => JSON.parse(text)).find((frame) => frame.signal?.kind === "offer")?.signal;
    expect(offer?.sdp).toBe("DESKTOP_OFFER");
    const answer = async (sdp: string, auth?: SignalAuth) => {
      socket.deliver({ type: "signal", signal: { kind: "answer", sdp, ...(auth ? { auth } : {}) } });
      await vi.advanceTimersByTimeAsync(0);
    };
    return { socket, peer: opened.peers[0], offer, answer, refused };
  }

  it("signs its offer and connects to an answer the paired phone signed", async () => {
    const { socket, peer, offer, answer, refused } = await offeredToPhone();
    const signed = signalAuthMessage({ kind: "offer", ...devices, offerSdp: "DESKTOP_OFFER" });
    expect(verifySignature(desktop.raw, signed, offer.auth?.sig ?? "")).toBe(true);

    await answer("PHONE_ANSWER", answerSignedBy(phone, "PHONE_ANSWER"));
    expect(peer.remoteAnswers).toEqual(["PHONE_ANSWER"]);
    expect(peer.closed).toBe(false);
    expect(socket.closed).toBe(false);
    expect(refused).toEqual([]);
  });

  it.each<[string, SignalAuth | undefined]>([
    ["with no signature", undefined],
    ["signed by a key that is not the phone's", answerSignedBy(newKey(), "RELAY_ANSWER")],
    ["swapped in under the phone's signature for another answer", answerSignedBy(phone, "PHONE_ANSWER")],
  ])("refuses an answer %s: never applied, connection dropped, owner told, then re-dialed", async (_how, auth) => {
    const { socket, peer, answer, refused } = await offeredToPhone();
    await answer("RELAY_ANSWER", auth);
    expect(peer.remoteAnswers).toEqual([]);
    expect(peer.closed).toBe(true);
    expect(socket.closed).toBe(true);
    expect(refused).toEqual([REFUSED_ANSWER_MESSAGE]);

    expect(opened.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_RECONNECT_MS * 1.25); // the longest jitter allows
    expect(opened.sockets).toHaveLength(2);
  });
});
