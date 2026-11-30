// Slack's Socket Mode: events arrive over a WebSocket the app opens, so no
// public Request URL is needed, which is what lets a Slack app run on a home
// machine.
//
// Every envelope is acknowledged at once by echoing its id; Slack retries an
// unacknowledged one. A `disconnect` frame (Slack rotates connections every
// few hours) or a dropped socket opens a fresh URL and reconnects. A token
// Slack refuses when asked for a URL is final: retrying cannot fix it.

import WebSocket from "ws";
import { backoffDelay } from "../messaging-bridge/connection.js";
import { slackLog, openSocketUrl } from "./api.js";

const FATAL_ERRORS = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "not_allowed_token_type"]);

/** The part of a socket this client uses, so a test can stand one in. */
export interface SlackSocket {
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: (code: number) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  send(data: string): void;
  close(code?: number): void;
}

export interface SocketEvents {
  /** The connection said hello: events will flow. */
  ready: () => void;
  /** One Events API event (`payload.event`), already acknowledged. */
  event: (event: any, eventId: string) => void;
  fatal: (message: string) => void;
}

export interface SocketDeps {
  openUrl?: (appToken: string) => Promise<string>;
  openSocket?: (url: string) => SlackSocket;
}

export class SlackSocketClient {
  private socket: SlackSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private running = false;
  private readonly openUrl: (appToken: string) => Promise<string>;
  private readonly openSocket: (url: string) => SlackSocket;

  constructor(private readonly appToken: string, private readonly events: SocketEvents, deps: SocketDeps = {}) {
    this.openUrl = deps.openUrl ?? openSocketUrl;
    this.openSocket = deps.openSocket ?? ((url) => new WebSocket(url) as unknown as SlackSocket);
  }

  start(): void {
    this.running = true;
    void this.open();
  }

  stop(): void {
    this.running = false;
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    const socket = this.socket;
    this.socket = null;
    try { socket?.close(1000); } catch { /* already closed */ }
  }

  private async open(): Promise<void> {
    if (!this.running) return;
    let url: string;
    try {
      url = await this.openUrl(this.appToken);
    } catch (e) {
      const error = (e as Error).message;
      if (FATAL_ERRORS.has(error)) {
        this.running = false;
        this.events.fatal(`Slack refused the app-level token (${error}). Create one under Basic Information → App-Level Tokens with the connections:write scope.`);
        return;
      }
      slackLog.warn(`[slack] Could not open a socket URL: ${error}`);
      return this.scheduleOpen();
    }
    if (!this.running) return;
    const socket = this.openSocket(url);
    this.socket = socket;
    socket.on("message", (data) => { if (this.socket === socket) this.receive(socket, String(data)); });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.scheduleOpen();
    });
    socket.on("error", (e) => slackLog.warn(`[slack] Socket error: ${e.message}`));
  }

  private receive(socket: SlackSocket, raw: string): void {
    let frame: any;
    try { frame = JSON.parse(raw); } catch { return; }
    if (frame.envelope_id) {
      try { socket.send(JSON.stringify({ envelope_id: frame.envelope_id })); }
      catch (e) { slackLog.warn(`[slack] Ack failed: ${(e as Error).message}`); }
    }
    if (frame.type === "hello") { this.failures = 0; this.events.ready(); return; }
    if (frame.type === "disconnect") { this.reconnect(); return; }
    if (frame.type === "events_api" && frame.payload?.event) {
      this.events.event(frame.payload.event, String(frame.payload.event_id ?? frame.envelope_id));
    }
  }

  private reconnect(): void {
    const socket = this.socket;
    this.socket = null;
    try { socket?.close(1000); } catch { /* already closed */ }
    this.failures = 0;
    void this.open();
  }

  private scheduleOpen(): void {
    if (!this.running) return;
    this.failures++;
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => { this.retry = null; void this.open(); }, backoffDelay(this.failures));
  }
}
