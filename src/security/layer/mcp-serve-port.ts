/**
 * The port this machine serves its agent on over MCP, as the egress gate sees
 * it (src/mcp-serve/). Calling its own serve port would let the agent start
 * turns as a peer of itself, so security-config.ts `reservedLoopbackPorts`
 * withholds from every agent path:
 *   - the configured port while serving is on, and the home network's port
 *     while that is on too, read from the setting on every check, so it holds
 *     before the listener binds and in every thread (the browser egress worker
 *     reads the same file);
 *   - every port a serve listener is bound to right now, set by the listener
 *     itself, so a port that still holds a socket after the setting moved
 *     away stays withheld until the socket closes.
 * The listener answers only while the setting names its bound port with
 * serving on (mcp-serve/listener.ts), so a served port is always the first.
 * A configured port the app itself listens on is never a serve port (boot
 * refuses it), so the gates exempt it (security-config.ts
 * isReservedLoopbackPort).
 *
 * A leaf the serve module depends on, never the reverse: the security layer
 * must not import a feature module. It owns the setting's file name and the
 * rule for its on/off switch and port; mcp-serve/config.ts reads the rest.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../../lax-data-dir.js";

export const MCP_SERVE_FILE = "mcp-serve.json";
/** The port serving binds unless the user picks another. */
export const DEFAULT_MCP_SERVE_PORT = 7017;
/** The port serving binds on the home network (TLS only) unless the user picks another. */
export const DEFAULT_MCP_SERVE_LAN_PORT = 7018;

export function mcpServeConfigPath(dataDir: string = getLaxDir()): string {
  return join(dataDir, MCP_SERVE_FILE);
}

const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 65535;

/**
 * The switches as stored: serving on or off and its port on this computer;
 * whether it also answers the home network, and on which port. Anything but
 * `true` is off.
 */
export interface McpServeSwitch {
  enabled: boolean;
  port: number;
  homeNetwork: boolean;
  lanPort: number;
}

/** The switches from the parsed setting. */
export function parseMcpServeSwitch(raw: Record<string, unknown>): McpServeSwitch {
  return {
    enabled: raw.enabled === true,
    port: isPort(raw.port) ? raw.port : DEFAULT_MCP_SERVE_PORT,
    homeNetwork: raw.homeNetwork === true,
    lanPort: isPort(raw.lanPort) ? raw.lanPort : DEFAULT_MCP_SERVE_LAN_PORT,
  };
}

/** The switches as stored. A missing or unreadable file is serving off. */
export function readMcpServeSwitch(dataDir: string = getLaxDir()): McpServeSwitch {
  const path = mcpServeConfigPath(dataDir);
  try {
    if (existsSync(path)) return parseMcpServeSwitch(JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>);
  } catch { /* unreadable: off */ }
  return parseMcpServeSwitch({});
}

const bound = new Set<string>();

/** A serve listener bound `port`. */
export function addMcpServeBoundPort(port: number | string): void {
  bound.add(String(port));
}

/** A serve listener on `port` closed. */
export function removeMcpServeBoundPort(port: number | string): void {
  bound.delete(String(port));
}

/** Every port no agent path may reach because this machine serves its agent
 *  there: the configured one while on, the home network's while that is on
 *  too (its listener binds every address, loopback included), and each bound one. */
export function mcpServeReservedPorts(dataDir: string = getLaxDir()): string[] {
  const ports = new Set(bound);
  const configured = readMcpServeSwitch(dataDir);
  if (configured.enabled) ports.add(String(configured.port));
  if (configured.enabled && configured.homeNetwork) ports.add(String(configured.lanPort));
  return [...ports];
}
