// Whether this machine serves its agent over MCP, on which port, whether it
// also answers the home network (and on which port), and who may call it:
// `<lax data dir>/mcp-serve.json`. Off until the user turns it on in
// Settings. The file never syncs (sync/constants.ts CONTROL_FILES_NOT_SYNCED)
// and no agent file tool writes it (security/layer/lax-data-catalog.ts,
// "blocked"): it decides who reaches this agent from outside.
//
// The file's name and the rule for its on/off switch and port live in the
// security layer's leaf (security/layer/mcp-serve-port.ts), which withholds
// the serve port from every agent path; this module reads the peers.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { DEFAULT_MCP_SERVE_LAN_PORT, mcpServeConfigPath, parseMcpServeSwitch } from "../security/layer/mcp-serve-port.js";
import { atomicWriteFileSync } from "../util/json-store.js";
import { stopPeerTasks } from "./peer-tasks.js";
import { forgetPeerRefusals } from "./activity.js";
import { closeWatchFeed } from "./watch-switch.js";

/**
 * Who a caller is. `machine`: another Agent X the user paired. `local-app`:
 * an app on this computer the user approved, which reaches the loopback
 * listener only. Both are approved peers with the same limits and audit, and
 * the same tools but for an app approved only to watch (ServeAccess).
 */
export type ServePeerKind = "machine" | "local-app";
export const SERVE_PEER_KINDS: readonly ServePeerKind[] = ["machine", "local-app"];

/**
 * What an app may do when it is not the usual asking: `watch` reads what the
 * agents are doing (the served tool of that name) and nothing else. Only an
 * app on this computer holds it. A peer with no access of its own asks.
 */
export type ServeAccess = "watch";

/** Whether a caller of `kind` may hold `access`. Anything but a watching app and the usual asking is nothing this machine serves. */
export function isPeerAccess(kind: ServePeerKind, access: unknown): access is ServeAccess | undefined {
  return access === undefined || (access === "watch" && kind === "local-app");
}

export interface ServePeer {
  /** Stable id, never shown as the caller's word. */
  id: string;
  kind: ServePeerKind;
  /** The name the user confirmed when approving it; never one the caller sent. */
  name: string;
  /** SHA-256 of the peer's token, hex. The token itself is never stored. */
  tokenHash: string;
  createdAt: string;
  /** Absent: it asks. */
  access?: ServeAccess;
  /** Turns it may start in a day, when the user changed it from the default
   *  (DEFAULT_PEER_TURNS_PER_DAY). The work its turns hand on counts too. */
  turnsPerDay?: number;
}

/** The most turns a day the setting may give one peer. */
export const MAX_PEER_TURNS_PER_DAY = 10_000;
/** Turns a peer may start in a day unless its own setting says otherwise:
 *  its `ask` turns and every run they hand on. The owner's answer, 2026-12-01. */
export const DEFAULT_PEER_TURNS_PER_DAY = 200;

/** The turns a day this peer may start. */
export function peerTurnsPerDay(peer: Pick<ServePeer, "turnsPerDay">): number {
  return peer.turnsPerDay ?? DEFAULT_PEER_TURNS_PER_DAY;
}

export interface McpServeConfig {
  enabled: boolean;
  /** The loopback listener's port: this computer only, plain HTTP. */
  port: number;
  /** Whether serving also answers the home network, over TLS only. The
   *  owner's switch in Settings, never the agent's (owner's answer to Q4,
   *  2026-12-01). Absent: off. */
  homeNetwork?: boolean;
  /** The home network listener's port. Absent: DEFAULT_MCP_SERVE_LAN_PORT. */
  lanPort?: number;
  peers: ServePeer[];
}

/** Which of the two listeners: this computer's (plain HTTP on loopback) or the home network's (TLS). */
export type ServeNetwork = "loopback" | "home-network";

/** A listener as the setting is checked against it: which one, at the port it is bound to. */
export interface ServeAt {
  network: ServeNetwork;
  port: number;
}

/** The home network listener's port, as set or by default. */
export function serveLanPort(config: Pick<McpServeConfig, "lanPort">): number {
  return config.lanPort ?? DEFAULT_MCP_SERVE_LAN_PORT;
}

/**
 * Whether `config` has serving on at the listener `at`: serving on, and for
 * this computer's listener its port, for the home network's the home network
 * switch on too and its own port, never the same as this computer's.
 */
export function servingAt(config: McpServeConfig, at: ServeAt): boolean {
  if (!config.enabled) return false;
  if (at.network === "loopback") return config.port === at.port;
  return config.homeNetwork === true && serveLanPort(config) === at.port && at.port !== config.port;
}

const HASH_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** No control, format, private-use or unassigned character, and no line or paragraph break. */
const PRINTABLE_LINE_RE = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;

/**
 * A peer's name: one line of printable characters, no space at either end, at
 * most 80 long. Every later reader (the source a peer's message is wrapped
 * under, the approval card, the panel) takes it from the stored row, so the
 * row is where the rule holds: issuePeerToken refuses a name that breaks it,
 * and a stored row that breaks it is dropped.
 */
export function isPeerName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 80 && name === name.trim() && PRINTABLE_LINE_RE.test(name);
}

function parsePeer(raw: unknown): ServePeer | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.id !== "string" || !ID_RE.test(p.id)) return null;
  if (!SERVE_PEER_KINDS.includes(p.kind as ServePeerKind)) return null;
  if (!isPeerName(p.name)) return null;
  if (typeof p.tokenHash !== "string" || !HASH_RE.test(p.tokenHash)) return null;
  // The row is dropped, not only the field: without it the caller would be
  // served as one that asks, which nobody approved.
  if (!isPeerAccess(p.kind as ServePeerKind, p.access)) return null;
  const perDay = p.turnsPerDay;
  const turnsPerDay = Number.isInteger(perDay) && (perDay as number) >= 0 && (perDay as number) <= MAX_PEER_TURNS_PER_DAY ? perDay as number : undefined;
  return {
    id: p.id, kind: p.kind as ServePeerKind, name: p.name, tokenHash: p.tokenHash, createdAt: typeof p.createdAt === "string" ? p.createdAt : "",
    ...(p.access ? { access: p.access } : {}),
    ...(turnsPerDay !== undefined ? { turnsPerDay } : {}),
  };
}

/** The stored settings. A missing or unreadable file is serving off; a malformed peer row is dropped, never half-read. */
export function readMcpServeConfig(dataDir: string = getLaxDir()): McpServeConfig {
  const off: McpServeConfig = { ...parseMcpServeSwitch({}), peers: [] };
  const path = mcpServeConfigPath(dataDir);
  if (!existsSync(path)) return off;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    const peers = Array.isArray(raw.peers) ? raw.peers.map(parsePeer).filter((p): p is ServePeer => p !== null) : [];
    return { ...parseMcpServeSwitch(raw), peers };
  } catch {
    return off;
  }
}

/**
 * Whether `config` serves `peer` at the listener `at`: `served`, `off`
 * (serving is off there, or on another port), or `revoked` (no peer listed
 * with that id and token any more). Read again after a request's body and
 * right before a turn starts, so a revoke that lands while a request waits
 * stops it there.
 */
export function peerServing(config: McpServeConfig, at: ServeAt, peer: Pick<ServePeer, "id" | "tokenHash">): "served" | "off" | "revoked" {
  if (!servingAt(config, at)) return "off";
  return config.peers.some((p) => p.id === peer.id && p.tokenHash === peer.tokenHash) ? "served" : "revoked";
}

/**
 * Writes the settings whole through the canonical atomic writer, which retries
 * a rename that a reader holding the file blocks for a moment (the browser
 * egress worker reads it too), readable by this user only. A peer the new
 * settings no longer serve (revoked, or serving turned off) has its running
 * turns stopped, the runs they handed on cancelled (ops and builds, found by
 * their stamp) and the background programs started in its threads ended: its
 * token stops working on the next request, and none of that runs on. With no
 * app left that may watch, the watch feed closes too.
 */
export function writeMcpServeConfig(config: McpServeConfig, dataDir: string = getLaxDir()): void {
  const path = mcpServeConfigPath(dataDir);
  const before = readMcpServeConfig(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  const served = (peerId: string) => config.enabled && config.peers.some((p) => p.id === peerId);
  const dropped = before.enabled ? before.peers.filter((p) => !served(p.id)).map((p) => p.id) : [];
  stopPeerTasks(served, "This machine stopped serving you, so the turn was stopped.", dropped);
  // A revoked peer's refusal counts go with it; turning serving off keeps them.
  forgetPeerRefusals((peerId) => config.peers.some((p) => p.id === peerId));
  if (!config.peers.some((p) => p.access === "watch" && served(p.id))) closeWatchFeed();
}
