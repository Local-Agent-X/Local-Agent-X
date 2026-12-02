// canonicalFetch's pinned origin (CanonicalFetchOptions.pinnedOrigin): another
// Agent X this machine paired with, reached only over a TLS connection showing
// the certificate it was paired with. The pin is compared when the handshake
// completes, before undici writes a byte of the request; a self-signed
// certificate is accepted by that pin alone, never by its name or an
// authority. No second egress path: canonicalFetch runs every other check on
// each hop and only takes its dispatcher from here (web-egress.ts
// dispatcherFor).
import { Agent, buildConnector } from "undici";
import type { TLSSocket } from "node:tls";
import type { TcpNetConnectOpts } from "node:net";
import { canonicalizeHost } from "../security/layer/ip-classification.js";

/** A server reached only by its certificate's pin (CanonicalFetchOptions.pinnedOrigin). */
export interface PinnedOrigin {
  /** The server's address; its origin (scheme, host and port) is what is pinned. */
  url: string;
  /** Its certificate's SHA-256 pin, as a TLS socket reports it (`fingerprint256`). */
  pin: string;
}

/** The pinned server showed another certificate: the connection was closed before a byte of the request was written. */
export class PinnedCertificateChanged extends Error {
  constructor(readonly host: string) {
    super(`The machine at ${host} showed a different certificate from the one it was paired with, so nothing was sent to it. If that machine was set up again, pair the two machines again (re-pair) in Settings.`);
    this.name = "PinnedCertificateChanged";
  }
}

/** The pinned origin `url` is on, or null: only the exact origin (scheme, host and port) is. */
export function onPinnedOrigin(url: string, pinned: PinnedOrigin | undefined): PinnedOrigin | null {
  if (!pinned) return null;
  try { return new URL(url).origin === new URL(pinned.url).origin ? pinned : null; } catch { return null; }
}

/**
 * Why a hop may not go, or null: it would reach the pinned server without its
 * pin (a pinned origin that is not https, an empty pin, or its host over
 * plain http), or one of the two addresses does not parse.
 */
export function pinnedReachRefusal(url: string, pinned: PinnedOrigin | undefined): string | null {
  if (!pinned) return null;
  let target: URL;
  let base: URL;
  try { target = new URL(url); base = new URL(pinned.url); } catch { return "Blocked: invalid URL (SSRF protection)"; }
  const why = "Blocked: another Agent X is reached only over https, by the certificate it was paired with";
  if (base.protocol !== "https:" || !pinned.pin) return why;
  if (target.protocol !== "https:" && canonicalizeHost(target.hostname) === canonicalizeHost(base.hostname)) return why;
  return null;
}

/** The connect-time DNS lookup a dispatcher pins names with (web-egress.ts pinningLookup). */
export type PinnedLookup = NonNullable<TcpNetConnectOpts["lookup"]>;

/**
 * A connector that hands undici a TLS connection only when its certificate
 * is `pin`: checked when the handshake completes, before undici writes the
 * request; any other certificate (or a plain socket) is closed unwritten.
 * Nothing vouches for a paired machine's self-signed certificate but this
 * pin, so the chain and the name are not checked; no session is resumed, so
 * every connection shows its certificate in a full handshake.
 */
function pinnedConnector(pin: string, lookup: PinnedLookup): buildConnector.connector {
  const want = pin.toUpperCase();
  const base = buildConnector({ rejectUnauthorized: false, minVersion: "TLSv1.3", maxCachedSessions: 0, allowH2: false, lookup });
  return (opts, cb) => base(opts, (err, socket) => {
    if (err || !socket) { cb(err ?? new Error("no connection"), null); return; }
    const seen = ((socket as TLSSocket).getPeerCertificate?.()?.fingerprint256 ?? "").toUpperCase();
    if (seen && seen === want) { cb(null, socket); return; }
    socket.destroy();
    cb(new PinnedCertificateChanged(opts.hostname), null);
  });
}

/** One dispatcher per pin (one paired machine), with where it dials: the origin and the name its DNS pin lets answer. */
const dispatchers = new Map<string, { at: string; agent: Agent }>();

/** Closes a dispatcher no request will be handed again; the requests it holds finish first. */
function retire(agent: Agent): void {
  void agent.close().catch(() => { /* already closed */ });
}

/**
 * The dispatcher for a hop on `pinned`'s origin. Kept per pin, so a machine
 * whose address the owner moved in Settings (same pin, a new origin) gets a
 * new dispatcher and the one at its old address is closed, not kept for the
 * life of the process. `at` names where it dials (the origin, and the host
 * name allowed to answer on the local network, if any).
 */
export function pinnedOriginDispatcher(pinned: PinnedOrigin, at: string, lookup: PinnedLookup): Agent {
  const pin = pinned.pin.toUpperCase();
  const kept = dispatchers.get(pin);
  if (kept?.at === at) return kept.agent;
  const agent = new Agent({ connect: pinnedConnector(pin, lookup) });
  dispatchers.set(pin, { at, agent });
  if (kept) retire(kept.agent);
  return agent;
}

/** The paired machine with certificate `pin` was forgotten: its dispatcher is closed and dropped. */
export function forgetPinnedOrigin(pin: string): void {
  const kept = dispatchers.get(pin.toUpperCase());
  if (!kept) return;
  dispatchers.delete(pin.toUpperCase());
  retire(kept.agent);
}
