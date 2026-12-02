/**
 * The port this machine serves its agent on over MCP, as the egress gate sees
 * it (src/mcp-serve/). Calling its own serve port would let the agent start
 * turns as a peer of itself, so security-config.ts `reservedLoopbackPorts`
 * withholds from every agent path:
 *   - the configured port while serving is on, read from the setting on every
 *     check, so it holds before the listener binds and in every thread (the
 *     browser egress worker reads the same file);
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

export function mcpServeConfigPath(dataDir: string = getLaxDir()): string {
  return join(dataDir, MCP_SERVE_FILE);
}

const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 65535;

/** Whether serving is on, and on which port, from the parsed setting. Anything but `true` is off. */
export function parseMcpServeSwitch(raw: Record<string, unknown>): { enabled: boolean; port: number } {
  return { enabled: raw.enabled === true, port: isPort(raw.port) ? raw.port : DEFAULT_MCP_SERVE_PORT };
}

/** The switch as stored. A missing or unreadable file is serving off. */
export function readMcpServeSwitch(dataDir: string = getLaxDir()): { enabled: boolean; port: number } {
  const path = mcpServeConfigPath(dataDir);
  try {
    if (existsSync(path)) return parseMcpServeSwitch(JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>);
  } catch { /* unreadable: off */ }
  return { enabled: false, port: DEFAULT_MCP_SERVE_PORT };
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

/** Every port no agent path may reach because this machine serves its agent there: the configured one while on, and each bound one. */
export function mcpServeReservedPorts(dataDir: string = getLaxDir()): string[] {
  const ports = new Set(bound);
  const configured = readMcpServeSwitch(dataDir);
  if (configured.enabled) ports.add(String(configured.port));
  return [...ports];
}
