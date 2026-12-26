/**
 * Which public address stands for which of this server's loopback listeners.
 *
 * Agent X and every app it built have an origin of their own, told apart by
 * port (server/agent-origin.ts). From outside there is one port, so they are
 * told apart by name, one to one, and the browser keeps them as separate:
 *
 *   https://agent.example.com            the interface
 *   https://files.agent.example.com      workspace files
 *   https://app-53991.agent.example.com  the app whose port is 53991
 *
 * An app's port is its own for good (server/app-origins.ts), so is its name.
 * Only listeners open right now have one: no name reaches another program.
 */
import { isAgentOriginPort, sharedAgentOriginPort } from "../security/layer/agent-origin-port.js";

export interface DoorAddress {
  /** https://agent.example.com */
  origin: string;
  /** agent.example.com, with the port when it is not 443. */
  host: string;
  /** The interface's own listener. */
  uiPort: number;
}

export function doorAddress(address: string, uiPort: number): DoorAddress {
  const url = new URL(address);
  return { origin: url.origin, host: url.host, uiPort };
}

/** The loopback port a Host header names, or null for a name that is not ours. */
export function portOfHost(door: DoorAddress, host: string | undefined): number | null {
  const asked = (host ?? "").toLowerCase();
  if (asked === door.host) return door.uiPort;
  if (!asked.endsWith("." + door.host)) return null;
  const label = asked.slice(0, -door.host.length - 1);
  if (label === "files") return Number(sharedAgentOriginPort()) || null;
  const port = label.match(/^app-(\d{1,5})$/)?.[1];
  return port && port !== sharedAgentOriginPort() && isAgentOriginPort(port) ? Number(port) : null;
}

/** The public origin of a loopback port, or null when it has none. */
export function publicOriginOf(door: DoorAddress, port: string): string | null {
  if (port === String(door.uiPort)) return door.origin;
  if (port === sharedAgentOriginPort()) return `https://files.${door.host}`;
  return isAgentOriginPort(port) ? `https://app-${port}.${door.host}` : null;
}

/** A browser's Origin as the listener behind the door knows it. "null" (a
 *  sandboxed page) stays; anyone else's is not translated: null. */
export function loopbackOriginOf(door: DoorAddress, origin: string): string | null {
  if (origin === "null") return origin;
  if (!origin.startsWith("https://")) return null;
  const port = portOfHost(door, origin.slice("https://".length));
  return port === null ? null : `http://127.0.0.1:${port}`;
}

/** A public origin as a socket's: a page's sockets have the page's names. */
const forSockets = (origin: string): string => origin.replace(/^http/, "ws");

/** Text a listener wrote with loopback origins in it (a redirect, a
 *  Content-Security-Policy, a page), with the public ones instead. `:*`, the
 *  policies' "any listener of this machine", becomes every name of the door.
 *
 *  Every way such an origin is written is translated: either name of this
 *  machine (127.0.0.1, localhost), and a socket's scheme (ws, wss) as a page's
 *  (http, https). The policies name both, and one left as written tells a
 *  browser somewhere else that the page may reach that browser's own machine
 *  (addresses.test.ts reads every wildcard the server writes). */
export function toPublicOrigins(door: DoorAddress, text: string): string {
  return text.replace(/(https?|wss?):\/\/(?:127\.0\.0\.1|localhost):(\*|\d+)/g, (written, scheme: string, port: string) => {
    const named = scheme.startsWith("ws") ? forSockets : (origin: string) => origin;
    if (port === "*") return `${named(door.origin)} ${named(`https://*.${door.host}`)}`;
    const origin = publicOriginOf(door, port);
    return origin === null ? written : named(origin);
  });
}
