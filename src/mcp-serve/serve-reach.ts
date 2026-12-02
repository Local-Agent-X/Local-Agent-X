// Which callers each serve listener answers, and the home network's TLS
// server. Two listeners, one handler (listener.ts):
//
//   - this computer: 127.0.0.1, plain HTTP. Approved apps on this computer
//     and, in a test, a machine in the same process. A token crosses
//     loopback only.
//   - the home network: the owner's switch in Settings (never the agent's),
//     TLS only, on a port of its own. It binds every address (`::`, both
//     families, or `0.0.0.0` where IPv6 is off) rather than this machine's
//     current one, so a DHCP lease that moves the machine's address needs no
//     restart and no rebind, and a second network card works the same. The
//     bind is wide; what it answers is not: a connection is dropped before
//     the TLS handshake unless both its ends are this computer or a home
//     network address (loopback, private use, link local, unique local;
//     isHomeNetworkAddress), so a public address, on either side, never
//     reaches a byte of TLS. The request is checked again before its token
//     is read. Plain HTTP to this port never completes a handshake, so it is
//     refused unread; there is no LAN listener without TLS.
//
// The Host check differs on purpose. On loopback it must name 127.0.0.1 or
// localhost. On the home network it must name this listener's port, under
// whatever name or address the caller used, since the address moves with
// DHCP: the check a browser's DNS rebinding would need to pass is the TLS
// handshake against a self-signed certificate no browser trusts, then the
// Origin refusal, then the token.
//
// The Linux whole-server cage keeps the host's network (sandbox/bwrap.ts,
// server scope: no --unshare-net; home-network.test.ts pins it), and macOS's
// server profile has no network rules, so the bind works caged.
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { ServerOptions } from "node:http";
import type { Socket } from "node:net";
import { isHomeNetworkAddress, isLoopbackAddress } from "../security/layer/ip-classification.js";
import type { ServeCertificate } from "./cert.js";
import type { ServeNetwork } from "./config.js";

export interface ServeReach {
  readonly network: ServeNetwork;
  /** The refusal (403) of a request from an address this listener does not answer. */
  readonly elsewhere: string;
  /** Whether a connection between these two addresses is one this listener answers. */
  admits(socket: { remoteAddress?: string; localAddress?: string }): boolean;
  /** Whether a request's Host header names this listener, bound to `port`. */
  namesListener(host: string | undefined, port: number): boolean;
}

export const LOOPBACK_REACH: ServeReach = {
  network: "loopback",
  elsewhere: "This listener answers this computer only",
  admits: (socket) => isLoopbackAddress(socket.remoteAddress),
  namesListener: (host, port) => host === `127.0.0.1:${port}` || host === `localhost:${port}`,
};

export const HOME_NETWORK_REACH: ServeReach = {
  network: "home-network",
  elsewhere: "This listener answers this computer and its home network only",
  admits: (socket) => isHomeNetworkAddress(socket.remoteAddress) && isHomeNetworkAddress(socket.localAddress),
  namesListener: (host, port) => {
    const suffix = `:${port}`;
    return typeof host === "string" && host.length > suffix.length && host.endsWith(suffix) && !/[\s/\\@]/.test(host);
  },
};

/** Where the home network listener binds, in order: both families, then IPv4 alone where IPv6 is off. */
export const HOME_NETWORK_BIND_HOSTS: readonly string[] = ["::", "0.0.0.0"];

/** A TLS handshake that has not finished by then is dropped (Node's default holds the connection two minutes). */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Connections one address may hold open at once on the home network
 *  listener; past it a new one is dropped, so one host on the network cannot
 *  hold every slot the listener has (its maxConnections) and keep the owner's
 *  other machine out. On loopback every caller shares 127.0.0.1, so this
 *  computer's listener has no such cap. */
export const MAX_CONNECTIONS_PER_SOURCE = 8;

/**
 * The home network listener's server: TLS 1.3 only, with this machine's
 * certificate, dropping a connection before its handshake begins when either
 * end is off the home network or its source already holds
 * MAX_CONNECTIONS_PER_SOURCE.
 */
export function createHomeNetworkServer(tls: ServeCertificate, options: ServerOptions): HttpsServer {
  const server = createHttpsServer({ ...options, key: tls.key, cert: tls.cert, minVersion: "TLSv1.3", handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
  const held = new Map<string, number>();
  server.on("connection", (socket: Socket) => {
    const source = socket.remoteAddress ?? "";
    const count = held.get(source) ?? 0;
    if (!HOME_NETWORK_REACH.admits(socket) || count >= MAX_CONNECTIONS_PER_SOURCE) {
      socket.destroy();
      return;
    }
    held.set(source, count + 1);
    socket.once("close", () => {
      const left = (held.get(source) ?? 1) - 1;
      if (left > 0) held.set(source, left); else held.delete(source);
    });
  });
  return server;
}

/**
 * What the operating system may ask the first time serving opens to the home
 * network, for the serving panel (W4-9) to show beside the switch. Plain
 * words, no markup; `{port}` is the home network port.
 */
export const HOME_NETWORK_SYSTEM_PROMPTS: Readonly<Record<"win32" | "darwin" | "linux", string>> = {
  win32:
    "Windows may ask whether to allow Local Agent X on your networks. Allow it on private networks, so your other machine can reach this one. " +
    "Leave public networks unticked: this machine answers home network addresses only.",
  darwin:
    "macOS may ask whether Local Agent X may find and connect to devices on your local network: allow it on both machines, or they cannot reach each other " +
    "(you can change it later in System Settings, under Privacy & Security, then Local Network). If the macOS firewall is on, it may also ask whether " +
    "Local Agent X may accept incoming connections: allow it on this machine.",
  linux:
    "If this computer runs a firewall (ufw or firewalld, for example), let your home network reach TCP port {port}, or your other machine cannot reach this one.",
};

/** The prompt text for `platform`, with the port filled in; null where nothing is known to ask. */
export function homeNetworkSystemPrompt(platform: NodeJS.Platform, port: number): string | null {
  const text = (HOME_NETWORK_SYSTEM_PROMPTS as Partial<Record<NodeJS.Platform, string>>)[platform];
  return text ? text.replace("{port}", String(port)) : null;
}
