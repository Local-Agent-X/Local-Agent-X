// Bidirectional audio WebSocket — the transport layer for streaming voice.
//
// Protocol:
//   Path: /ws/voice
//   Auth: same token as /ws/chat (query param or sec-websocket-protocol)
//
// One socket carries audio over one of TWO transports, chosen by the client's
// opening `hello`:
//   (a) PCM (default; transport absent or "pcm") — audio rides this socket as
//       binary frames both ways: Int16 PCM, 16kHz mono, ~30ms per frame (480
//       samples, 960 bytes). Mic frames in, TTS frames out.
//   (b) WebRTC (hello.transport:"webrtc") — audio rides a werift VoicePeer
//       (mic in via Opus → 16kHz PCM → STT; TTS PCM → 48kHz Opus → paced RTP),
//       and this socket carries only SDP/ICE signaling plus the JSON control
//       events. Desktop is the OFFERER: on hello it sends `rtc_offer`, the
//       client replies `rtc_answer`, and both trickle `rtc_ice`. See the
//       "Optional WebRTC audio transport" section below.
//
// Control messages (JSON, one line) the handler accepts:
//   { type: "hello", sessionId, mode?, clientStt?, transport?, vocabulary? }  open session
//   { type: "eos" }                              end of speech (client-side)
//   { type: "transcript", text, isFinal? }       client-side STT result
//   { type: "client_speech", speaking }          client-side TTS started / is over
//   { type: "voice_settings", voice?, speed? }   live voice/speed change
//   { type: "rtc_answer", sdp }                  WebRTC only — SDP answer
//   { type: "rtc_ice", candidate }               WebRTC only — trickle ICE
//   { type: "bye" }                              close
//
// STT/LLM/TTS consumers attach to the frame stream via the factory registered
// with setVoiceSessionFactory() below.

import type { RawData } from "ws";
import type { Server } from "node:http";

import { createLogger } from "../logger.js";
import { maskErrorText } from "../security/secrets/index.js";
import { serveOperatorSocket } from "../server/ws-operator-auth.js";
import type { RtcIceCandidate } from "../webrtc/werift.js";
import { createPeerAudioRouter } from "./voice-peer-session.js";
import type { VoiceDevice } from "../channel-context.js";
import { runForSession } from "../session/private-session.js";
const logger = createLogger("voice.audio-ws");

/** A photo or file the user showed the agent on the call (or the camera's frame): the
 *  chat's attachment shape, which prepareAgentRequest reads. Its bytes are inline
 *  (`dataUrl`), or already in the uploads folder (`url`): the phone sends a file that is
 *  not a photo in pieces before it shares it, as it does for a typed message. */
export interface VoiceAttachment {
  name: string;
  type: string;
  isImage: boolean;
  dataUrl: string | null;
  /** `/uploads/<file>`, when the bytes are not inline. */
  url?: string;
  size: number;
  /** A camera frame: the agent sees it on this turn only. It is not kept on the user's
   *  row, so the chat never shows it and later turns never send it again (the agent
   *  "has eyes"; Peter, 2026-11-09). A photo the user shares is kept. */
  glance?: true;
}

export interface VoiceSession {
  /** Feed a 16kHz Int16 PCM frame from the client's mic */
  onMicFrame(frame: Int16Array): void;
  /** Called when the client explicitly signals end-of-speech */
  onEndOfSpeech?(): void;
  /** Called when the client updates voice settings (live, no restart) */
  onVoiceSettings?(settings: { voice?: string; speed?: number }): void;
  /** Called when the client transcribed locally (browser tier — Web Speech API).
   *  Bypasses server-side VAD + Whisper; finals go straight into the agent. */
  onTranscript?(text: string, isFinal: boolean): void;
  /** The client says the reply itself (Browser tier): it started, or has said
   *  all it was sent. */
  onClientSpeech?(speaking: boolean): void;
  /** Photos or files the user shared on the call; they go with their next words. */
  onAttach?(attachments: VoiceAttachment[]): void;
  /** The camera's latest frame while the user has it open on the call; null: closed. */
  onCameraFrame?(frame: string | null): void;
  /** The user stopped the camera watch from the phone (voice/camera-watch). */
  onCameraWatchStop?(): void;
  /** Called when the client disconnects or sends bye */
  close(): void;
}

export interface VoiceSessionContext {
  sessionId: string;
  /** The device the call runs on, set by the transport that opened it (the
   *  broker bridge is the phone app, this socket the desktop), never by a
   *  client claim. */
  device: VoiceDevice;
  /** Session intent. "chat" runs the full STT → LLM → TTS pipeline.
   *  "dictate" runs STT only — Whisper finals fire as `final` events for
   *  the client to consume into a textarea, but the agent + TTS never
   *  spin up. Saves token cost AND avoids playing a phantom reply when
   *  the user only wanted speech-to-text. Defaults to "chat" if missing. */
  mode?: "chat" | "dictate";
  /** Whether the client is doing STT on its own (real-browser Browser
   *  tier uses webkitSpeechRecognition and ships transcripts via the
   *  `transcript` message). When false, the server must run STT itself —
   *  Electron-Chromium can't reach Google's Speech API, so its renderer
   *  reports clientStt=false even on the Browser tier. Defaults to false
   *  if missing (safe — server runs STT, costs a Whisper round trip but
   *  produces correct output). */
  clientStt?: boolean;
  /** Names the speech-to-text is told to expect. "handler": Handler mode's orb, whose
   *  owner says app and window names (src/drive-mode/vocabulary.ts). None otherwise. */
  vocabulary?: "handler";
  sendAudio: (frame: Int16Array) => void;
  sendEvent: (event: Record<string, unknown>) => void;
}

/** A voice event as the client gets it. What failed is said in the words of the
 *  provider or engine that failed (`message`, a fallback's `reason`), which can
 *  quote the key they refused. */
export function maskEventErrors(event: Record<string, unknown>): Record<string, unknown> {
  const { message, reason } = event;
  if (typeof message !== "string" && typeof reason !== "string") return event;
  return {
    ...event,
    ...(typeof message === "string" ? { message: maskErrorText(message) } : {}),
    ...(typeof reason === "string" ? { reason: maskErrorText(reason) } : {}),
  };
}

export type VoiceSessionFactory = (ctx: VoiceSessionContext) => VoiceSession;

// Default factory: loopback. Echoes mic frames back as audio frames.
// Replaced by the orchestrator in Phase 3 once STT/LLM/TTS are wired up.
let sessionFactory: VoiceSessionFactory = (ctx) => ({
  onMicFrame(frame) { ctx.sendAudio(frame); },
  close() {},
});
const activeVoiceTeardowns = new Set<() => void>();

export function closeAllVoiceSessions(): void {
  for (const teardown of [...activeVoiceTeardowns]) teardown();
}

/** Register the real voice-session factory. Called from server.ts once the
 *  voice orchestrator is initialized (Phase 3). A call runs as its chat's
 *  work, its transcription and speech included, on every transport: a private
 *  chat's sound and words go to no cloud model (session/private-session.ts). */
export function setVoiceSessionFactory(factory: VoiceSessionFactory): void {
  sessionFactory = (ctx) => asChatWork(ctx.sessionId, runForSession(ctx.sessionId, () => factory(ctx)));
}

/** `session` with every method run as the work of its chat. Read per call, so
 *  a chat made private during a call is private from the next frame on. */
function asChatWork(sessionId: string, session: VoiceSession): VoiceSession {
  return new Proxy(session, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => runForSession(sessionId, () => value.apply(target, args) as unknown);
    },
  });
}

/** The currently-registered factory. The broker voice bridge reuses the SAME factory
 *  (wired with the real voiceTurnRunner) so broker voice runs the identical STT→LLM→TTS
 *  session — no forked voice brain, just a second transport in front of it. */
export function getVoiceSessionFactory(): VoiceSessionFactory {
  return sessionFactory;
}

// ── Optional WebRTC audio transport ──────────────────────────────────────
// When a client's `hello` requests transport:"webrtc", audio flows over a
// VoicePeer (mic in / TTS out) while this socket carries only SDP/ICE
// signaling + the existing JSON control events. Absent/"pcm" → unchanged
// binary-PCM-over-WS path. The peer is loaded lazily by the factory below, so
// werift never enters the boot graph through this file.

/** The slice of VoicePeer the WS handler drives. */
interface VoicePeerLike {
  createOffer(): Promise<string>;
  applyAnswer(sdp: string): Promise<void>;
  addRemoteIce(c: RtcIceCandidate): Promise<void>;
  writeTtsPcm(frame: Int16Array, sampleRate: number): void;
  /** Barge-in: drop all outbound TTS PCM still queued in the RTP pacer. */
  interruptTts(): void;
  close(): Promise<void>;
}

type VoicePeerFactory = (handlers: {
  onLocalIce: (c: RtcIceCandidate | null) => void;
  onConnectionState: (s: string) => void;
  onMicPcm: (frame: Int16Array) => void;
}) => Promise<VoicePeerLike>;

// Lazy dynamic import keeps werift/opus out of the boot graph AND lets the
// unit test inject a fake peer via setVoicePeerFactory().
let peerFactory: VoicePeerFactory = async (h) => (await import("./voice-peer.js")).VoicePeer.create(h);

/** Register a custom peer factory (real default = lazy VoicePeer; tests inject a fake). */
export function setVoicePeerFactory(f: VoicePeerFactory): void {
  peerFactory = f;
}

export function setupVoiceWebSocket(server: Server, authToken: string, maxPayloadBytes: number): void {
  // The upgrade, the cross-site Origin refusal and the operator token are the
  // chat socket's (server/ws-operator-auth.ts); every call is worth a line here.
  const voiceSocket = { path: "/ws/voice", operatorToken: authToken, maxPayloadBytes, logger, tag: "voice-ws", logConnections: true };
  serveOperatorSocket(server, voiceSocket, (ws) => {
    let sessionId = "";
    let session: VoiceSession | null = null;
    let closed = false;
    let peer: VoicePeerLike | null = null;
    let transport: "pcm" | "webrtc" = "pcm";

    const ctx: VoiceSessionContext = {
      get sessionId() { return sessionId; },
      device: "desktop",
      sendAudio(frame: Int16Array) {
        if (closed || ws.readyState !== ws.OPEN) return;
        // Send as binary. ws will transmit the raw bytes.
        ws.send(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength), { binary: true });
      },
      sendEvent(event) {
        if (closed || ws.readyState !== ws.OPEN) return;
        ws.send(JSON.stringify(maskEventErrors(event)));
      },
    };

    // Single source of truth for tearing down the session + peer. Idempotent via
    // the `closed` flag: whoever fires first (ws-close OR a terminal rtc state)
    // wins, the other becomes a no-op — so ws-close-then-failed and
    // failed-then-ws-close both tear down exactly once. The binary/JSON handlers
    // and sendAudio/sendEvent all gate on `closed`, so flipping it here also stops
    // routing audio. The WS itself is NOT closed here: webrtc errors leave the
    // signaling socket open (mirrors the webrtc_setup_failed path), and the phone
    // drives reconnect by opening a fresh socket.
    const teardown = (): void => {
      if (closed) return;
      closed = true;
      activeVoiceTeardowns.delete(teardown);
      try { session?.close(); } catch (e) {
        logger.warn(`[voice-ws] session close threw: ${(e as Error).message}`);
      }
      session = null;
      void peer?.close().catch((e: unknown) => {
        logger.warn(`[voice-ws] peer close threw: ${(e as Error).message}`);
      });
      peer = null;
      logger.info(`[voice-ws] session closed: ${sessionId || "(no-hello)"}`);
    };
    activeVoiceTeardowns.add(teardown);

    ws.on("message", async (data: RawData, isBinary: boolean) => {
      if (closed) return;

      if (isBinary) {
        // Audio is on WebRTC now — ignore inbound binary on the WS in that mode.
        if (transport === "webrtc") return;
        // PCM frame from mic
        if (!session) return; // client sent audio before hello
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        // Int16Array view over the same buffer (no copy)
        const frame = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
        session.onMicFrame(frame);
        return;
      }

      // JSON control message
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "hello") {
          sessionId = String(msg.sessionId || "");
          if (!sessionId) { ws.close(4000, "hello requires sessionId"); return; }
          const mode: "chat" | "dictate" = msg.mode === "dictate" ? "dictate" : "chat";
          const clientStt = msg.clientStt === true;
          const vocabulary = msg.vocabulary === "handler" ? "handler" as const : undefined;
          const reqTransport = msg.transport === "webrtc" ? "webrtc" : "pcm";

          // For webrtc, AUDIO leaves the WS: sendAudio routes TTS PCM to the peer at the
          // snooped engine rate, and the wrapped sendEvent snoops that rate + flushes the
          // RTP pacer on barge-in. createPeerAudioRouter owns BOTH behaviors and is shared
          // with the broker voice path, so they can never drift. The control plane stays on
          // the WS — only audio moves. The router reads `peer` live (it's built async below).
          const router = createPeerAudioRouter(() => peer);
          session = sessionFactory({
            sessionId,
            device: "desktop",
            mode,
            clientStt,
            vocabulary,
            sendAudio: reqTransport === "webrtc" ? router.sendAudio : ctx.sendAudio,
            sendEvent: reqTransport === "webrtc" ? router.wrapSendEvent(ctx.sendEvent) : ctx.sendEvent,
          });
          ctx.sendEvent({ type: "ready", sessionId, mode });
          logger.info(`[voice-ws] session opened: ${sessionId} (mode=${mode}, transport=${reqTransport})`);

          if (reqTransport === "webrtc") {
            transport = "webrtc";
            // Build the peer and send the offer asynchronously. `session` is
            // already assigned so onMicPcm can reference it; webrtcSendAudio
            // closes over `peer` (assigned below) and the `peer?.` guard covers
            // the window before it lands. A setup error is surfaced, never swallowed.
            void (async () => {
              try {
                peer = await peerFactory({
                  onMicPcm: (f) => session?.onMicFrame(f),
                  onLocalIce: (c) => ctx.sendEvent({ type: "rtc_ice", candidate: c }),
                  onConnectionState: (s) => {
                    if (s === "failed") {
                      // Terminal: the media path is gone. Tell the client (once,
                      // while the WS is still open) and tear down the peer +
                      // session so the Opus codecs + RTP pacer don't leak. Guard
                      // on `closed` so a normal ws-close that already tore down
                      // doesn't trigger a second error/teardown.
                      if (closed) return;
                      logger.warn(`[voice-ws] rtc state: failed — tearing down`);
                      ctx.sendEvent({ type: "error", message: "webrtc_failed" });
                      teardown();
                    } else if (s === "disconnected") {
                      // Transient: ICE may auto-recover. Log only, no teardown.
                      logger.info(`[voice-ws] rtc state: disconnected (awaiting recovery)`);
                    } else {
                      // "closed" is normally our own teardown; the rest are
                      // progress states. Log, don't act.
                      logger.info(`[voice-ws] rtc state: ${s}`);
                    }
                  },
                });
                if (closed) { void peer.close().catch(() => {}); peer = null; return; }
                const sdp = await peer.createOffer();
                ctx.sendEvent({ type: "rtc_offer", sdp });
              } catch (e) {
                logger.error(`[voice-ws] webrtc setup failed: ${(e as Error).message}`);
                ctx.sendEvent({ type: "error", message: "webrtc_setup_failed" });
              }
            })();
          }
        } else if (msg.type === "rtc_answer") {
          try {
            const sdp = String(msg.sdp || "");
            if (sdp) await peer?.applyAnswer(sdp);
          } catch (e) {
            logger.warn(`[voice-ws] rtc_answer failed: ${(e as Error).message}`);
          }
        } else if (msg.type === "rtc_ice") {
          // null candidate = end-of-candidates; safe to ignore on receive.
          if (msg.candidate && typeof msg.candidate === "object") {
            try {
              await peer?.addRemoteIce(msg.candidate as RtcIceCandidate);
            } catch (e) {
              logger.warn(`[voice-ws] rtc_ice failed: ${(e as Error).message}`);
            }
          }
        } else if (msg.type === "eos") {
          session?.onEndOfSpeech?.();
        } else if (msg.type === "transcript") {
          // Client-side STT (browser tier). The browser ran SpeechRecognition
          // locally and is feeding us the transcript directly — no PCM, no
          // server-side Whisper. Pass through to the session.
          if (typeof msg.text === "string" && msg.text.length > 0) {
            session?.onTranscript?.(msg.text, msg.isFinal !== false);
          }
        } else if (msg.type === "client_speech") {
          session?.onClientSpeech?.(msg.speaking === true);
        } else if (msg.type === "voice_settings") {
          session?.onVoiceSettings?.({
            voice: typeof msg.voice === "string" ? msg.voice : undefined,
            speed: typeof msg.speed === "number" ? msg.speed : undefined,
          });
        } else if (msg.type === "bye") {
          ws.close(1000, "bye");
        }
      } catch (e) {
        logger.warn(`[voice-ws] bad control message: ${(e as Error).message}`);
      }
    });

    ws.on("close", () => {
      // Shared idempotent teardown: a no-op if a terminal rtc "failed" already
      // cleaned up, otherwise it closes the session + peer. Either way `closed`
      // is set so the message handlers stop routing.
      teardown();
    });

    ws.on("error", (err) => {
      logger.warn(`[voice-ws] socket error: ${err.message}`);
    });
  });

  logger.info(`[voice-ws] Listening on /ws/voice (auth-gated)`);
}
