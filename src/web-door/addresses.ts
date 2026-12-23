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

/** Text a listener wrote with loopback origins in it (a redirect, a
 *  Content-Security-Policy, a page), with the public ones instead. `:*`, the
 *  policies' "any listener of this machine", becomes every name of the door. */
export function toPublicOrigins(door: DoorAddress, text: string): string {
  return text.replace(/http:\/\/(127\.0\.0\.1|localhost):(\*|\d+)/g, (written, name: string, port: string) => {
    if (port !== "*") return publicOriginOf(door, port) ?? written;
    return name === "localhost" ? "" : `${door.origin} https://*.${door.host}`;
  });
}
