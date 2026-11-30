// Discord's gateway: the one live socket a bot receives messages on. No
// public URL is needed, which is what lets a bot run on a home machine.
//
// The protocol, as this client keeps it: HELLO gives the heartbeat interval;
// IDENTIFY (or RESUME, after a drop) signs in; a heartbeat with no ACK since
// the last one means the socket is a zombie and is replaced; RECONNECT and a
// resumable INVALID_SESSION resume, anything else identifies afresh. A close
// code that says the token or the intents are wrong is final: retrying cannot
// fix it, and Discord limits how often a bot may identify.
//
// Intents: direct messages only. A DM's content reaches a bot without the
// privileged Message Content intent, so the user has nothing to switch on in
// the developer portal.

import WebSocket from "ws";
import { backoffDelay } from "../messaging-bridge/connection.js";
import { discordLog, type DiscordUser } from "./api.js";

const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const INTENT_DIRECT_MESSAGES = 1 << 12;

/** Close codes no retry can fix, and what the user should do about each. */
const FATAL_CLOSES: Record<number, string> = {
  4004: "Discord refused the bot token. Copy it again from the Developer Portal (Bot → Reset Token).",
  4010: "Discord rejected the connection's shard settings.",
  4011: "This bot is in too many servers to connect without sharding.",
  4012: "Discord rejected the gateway version.",
  4013: "Discord rejected the requested intents.",
  4014: "Discord refused an intent this bot is not allowed. Check the bot's Privileged Gateway Intents in the Developer Portal.",
};

/** The part of a socket this client uses, so a test can stand one in. */
export interface GatewaySocket {
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: (code: number) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  send(data: string): void;
  close(code?: number): void;
}

export interface GatewayEvents {
  ready: (user: DiscordUser) => void;
  dispatch: (type: string, data: any) => void;
  /** A close no retry can fix; the client has stopped. */
  fatal: (message: string) => void;
}

export class DiscordGateway {
  private socket: GatewaySocket | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private acked = true;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private failures = 0;
  private running = false;

  constructor(
    private readonly token: string,
    private readonly events: GatewayEvents,
    private readonly openSocket: (url: string) => GatewaySocket = (url) => new WebSocket(url) as unknown as GatewaySocket,
  ) {}

  start(): void {
    this.running = true;
    this.open(GATEWAY_URL);
  }

  stop(): void {
    this.running = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    try { socket?.close(1000); } catch { /* already closed */ }
  }

  private open(url: string): void {
    if (!this.running) return;
    const socket = this.openSocket(url);
    this.socket = socket;
    socket.on("message", (data) => {
      if (this.socket !== socket) return;
      try { this.receive(JSON.parse(String(data))); }
      catch (e) { discordLog.warn(`[discord] Bad gateway frame: ${(e as Error).message}`); }
    });
    socket.on("close", (code) => { if (this.socket === socket) this.closed(code); });
    socket.on("error", (e) => discordLog.warn(`[discord] Gateway socket error: ${e.message}`));
  }

  private send(op: number, d: unknown): void {
    try { this.socket?.send(JSON.stringify({ op, d })); }
    catch (e) { discordLog.warn(`[discord] Gateway send failed: ${(e as Error).message}`); }
  }

  private receive(frame: { op: number; d: any; s?: number | null; t?: string | null }): void {
    if (typeof frame.s === "number") this.seq = frame.s;
    switch (frame.op) {
      case 10: return this.hello(Number(frame.d?.heartbeat_interval) || 41_250);
      case 11: this.acked = true; return;
      case 1: return this.send(1, this.seq);
      case 7: return this.reconnect(true);
      case 9: return this.reconnect(frame.d === true);
      case 0: return this.dispatch(String(frame.t), frame.d);
    }
  }

  private hello(intervalMs: number): void {
    this.clearHeartbeat();
    this.acked = true;
    this.heartbeat = setInterval(() => {
      if (!this.acked) {
        discordLog.warn("[discord] No heartbeat ACK; replacing the connection");
        return this.reconnect(true);
      }
      this.acked = false;
      this.send(1, this.seq);
    }, intervalMs);
    if (this.sessionId && this.seq !== null) {
      this.send(6, { token: this.token, session_id: this.sessionId, seq: this.seq });
    } else {
      this.send(2, { token: this.token, intents: INTENT_DIRECT_MESSAGES, properties: { os: process.platform, browser: "local-agent-x", device: "local-agent-x" } });
    }
  }

  private dispatch(type: string, data: any): void {
    if (type === "READY") {
      this.sessionId = data?.session_id ?? null;
      this.resumeUrl = data?.resume_gateway_url ?? null;
      this.failures = 0;
      if (data?.user) this.events.ready(data.user as DiscordUser);
      return;
    }
    if (type === "RESUMED") { this.failures = 0; return; }
    this.events.dispatch(type, data);
  }

  /** Drop this socket and open another, resuming the session when `resume`. */
  private reconnect(resume: boolean): void {
    if (!resume) { this.sessionId = null; this.seq = null; }
    const socket = this.socket;
    this.socket = null;
    this.clearHeartbeat();
    try { socket?.close(4000); } catch { /* already closed */ }
    this.scheduleOpen(resume ? 1000 : 2500);
  }

  private closed(code: number): void {
    this.socket = null;
    this.clearHeartbeat();
    const fatal = FATAL_CLOSES[code];
    if (fatal) {
      this.running = false;
      this.events.fatal(fatal);
      return;
    }
    // 4007 (bad sequence) and 4009 (session timed out) cannot resume.
    if (code === 4007 || code === 4009) { this.sessionId = null; this.seq = null; }
    this.failures++;
    this.scheduleOpen(backoffDelay(this.failures));
  }

  private scheduleOpen(delayMs: number): void {
    if (!this.running) return;
    if (this.retry) clearTimeout(this.retry);
    const url = this.sessionId && this.resumeUrl ? `${this.resumeUrl}/?v=10&encoding=json` : GATEWAY_URL;
    this.retry = setTimeout(() => { this.retry = null; this.open(url); }, delayMs);
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
  }
}
