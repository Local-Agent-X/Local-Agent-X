// Who may call the serve listener: one token per approved peer (another
// Agent X machine, or an app on this computer), and the serve listener's own
// guard against a flood of wrong ones.
//
// A token is 32 random bytes, handed out once when the user approves the peer
// and never stored: the settings keep its SHA-256 only, and a presented token
// is hashed and compared timing-safe against each stored hash. A token is
// valid on this listener only. It is not an RBAC token, so the UI server's
// `/api` answers it 401 (request-auth.ts), and nothing here reads or writes
// the UI server's flood guard (server-utils.ts): a flood on one port cannot
// lock the desktop out of the other.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getLaxDir } from "../lax-data-dir.js";
import { isLoopbackAddress } from "../security/layer/ip-classification.js";
import { isPeerAccess, isPeerName, readMcpServeConfig, type ServeAccess, type ServePeer, type ServePeerKind, writeMcpServeConfig } from "./config.js";

/** What every peer token starts with, so a leaked one is recognizable as this app's. */
const PEER_TOKEN_PREFIX = "laxpeer_";

function hashPeerToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf-8").digest();
}

/** An approved caller already has the name a new one would take. */
export class PeerNameTaken extends Error {
  constructor(name: string) { super(`A caller named "${name}" is already approved`); }
}

/**
 * Approves a peer: stores its hash and returns the token, the one time it
 * exists in the clear. The caller hands it to the peer and keeps no copy.
 * Throws on a name that breaks the stored rule (`isPeerName`), so no token is
 * handed out for a row that would never be read back, and on a name an
 * approved caller has (`PeerNameTaken`), so no two cards name two callers
 * alike, whatever was checked before. `access` is what the owner approved
 * when it is not the usual asking; only an app on this computer may watch.
 */
export function issuePeerToken(kind: ServePeerKind, name: string, dataDir: string = getLaxDir(), access?: ServeAccess): { peer: ServePeer; token: string } {
  if (!isPeerAccess(kind, access)) throw new Error("Only an app on this computer can be approved to watch");
  if (!isPeerName(name)) throw new Error("A peer's name is one line of at most 80 printable characters, with no space at either end");
  const config = readMcpServeConfig(dataDir);
  if (config.peers.some((p) => p.name === name)) throw new PeerNameTaken(name);
  const token = PEER_TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const peer: ServePeer = { id: randomUUID(), kind, name, tokenHash: hashPeerToken(token).toString("hex"), createdAt: new Date().toISOString(), ...(access ? { access } : {}) };
  writeMcpServeConfig({ ...config, peers: [...config.peers, peer] }, dataDir);
  return { peer, token };
}

/** Removes a peer; its token stops working on the next request. False when there was none. */
export function revokePeer(peerId: string, dataDir: string = getLaxDir()): boolean {
  const config = readMcpServeConfig(dataDir);
  const peers = config.peers.filter((p) => p.id !== peerId);
  if (peers.length === config.peers.length) return false;
  writeMcpServeConfig({ ...config, peers }, dataDir);
  return true;
}

/** Whether `token` has a peer token's shape: this app's prefix, and not past any length one could have. Anything else is no token at all. */
export function isPeerTokenShaped(token: string): boolean {
  return token.startsWith(PEER_TOKEN_PREFIX) && token.length <= 256;
}

/** The peer a presented token belongs to, or null. Every stored hash is compared, timing-safe. */
export function authenticatePeer(token: string, peers: readonly ServePeer[]): ServePeer | null {
  if (!isPeerTokenShaped(token)) return null;
  const presented = hashPeerToken(token);
  let match: ServePeer | null = null;
  for (const peer of peers) {
    const stored = Buffer.from(peer.tokenHash, "hex");
    if (stored.length === presented.length && timingSafeEqual(stored, presented) && !match) match = peer;
  }
  return match;
}

/**
 * Whether `peer` may call from `source`. An app on this computer reaches the
 * loopback listener only; its token presented from any other address is no
 * token at all.
 */
export function peerReachesFrom(peer: ServePeer, source: string): boolean {
  return peer.kind !== "local-app" || isLoopbackAddress(source);
}

export interface ServeFloodGuardOptions {
  /** Wrong tokens from one source address within `windowMs` before it is locked out. */
  maxFailures?: number;
  windowMs?: number;
  lockoutMs?: number;
  /** The most source addresses tracked at once; past it the oldest is forgotten. */
  maxSources?: number;
  now?: () => number;
}

interface SourceState { failures: number; windowStart: number; lockedUntil: number }

/**
 * The serve listener's own flood guard, per source address, loopback
 * included. It only ever refuses a wrong or missing token: the listener checks
 * the token first and serves a valid one whatever its source's count. On
 * loopback every caller shares 127.0.0.1, so a lock on the address alone
 * would keep every approved app out for one app's failures (the reason the UI
 * server's guard exempts loopback). Tokens are 256-bit, so serving a valid
 * one during a lockout costs no protection against guessing. The guard bounds
 * little of the work a flood costs: a request from a locked-out source with no
 * token, or nothing shaped like one (isPeerTokenShaped), is answered before
 * the setting is read, but one with a wrong token of the right shape still
 * reads the setting from disk and hashes its token before the lockout is
 * looked at (the listener's admit step), so all a lockout changes for it is a
 * 401 into a 429. Nothing clears a
 * source's count early: one caller's good token must not wipe the failures
 * another caller at the same address built up.
 */
export class ServeFloodGuard {
  private readonly sources = new Map<string, SourceState>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly lockoutMs: number;
  private readonly maxSources: number;
  private readonly now: () => number;

  constructor(opts: ServeFloodGuardOptions = {}) {
    this.maxFailures = opts.maxFailures ?? 10;
    this.windowMs = opts.windowMs ?? 60_000;
    this.lockoutMs = opts.lockoutMs ?? 5 * 60_000;
    this.maxSources = opts.maxSources ?? 1024;
    this.now = opts.now ?? Date.now;
  }

  /** Milliseconds `source` is still locked out for, or 0. */
  lockedFor(source: string): number {
    const state = this.sources.get(source);
    return state ? Math.max(0, state.lockedUntil - this.now()) : 0;
  }

  /** A wrong or missing token from `source`. */
  recordFailure(source: string): void {
    const now = this.now();
    let state = this.sources.get(source);
    if (!state || now - state.windowStart > this.windowMs) state = { failures: 0, windowStart: now, lockedUntil: state?.lockedUntil ?? 0 };
    state.failures++;
    if (state.failures >= this.maxFailures) {
      state.lockedUntil = now + this.lockoutMs;
      state.failures = 0;
      state.windowStart = now;
    }
    this.sources.delete(source);
    this.sources.set(source, state);
    if (this.sources.size > this.maxSources) this.sources.delete(this.sources.keys().next().value as string);
  }
}
