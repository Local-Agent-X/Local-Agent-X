/**
 * A personal agent's connector switches. Every connector connected to LAX
 * (integrations/connectors.ts) is off for a new agent; the user turns one on
 * per agent. On, a connector gives that agent three things and nothing more:
 * the tools that carry it, the stored secrets it uses, and, for an HTTP
 * integration, requests to its one API host.
 *
 * Off removes that agent's entry. It never touches the connection: the
 * integration stays installed, its secret stays in the vault, the MCP server
 * stays connected, and every other agent and the main chat keep theirs.
 */
import { connectedConnectors, type Connector } from "../integrations/connectors.js";
import { siteOf } from "../tool-execution/send-destinations.js";
import { destinationSpecsOf } from "../tool-registry.js";
import type { PersonalAgentBlock } from "./types.js";

const CONNECTORS_MAX = 64;

/** The agent's switched-on connectors that are connected right now. One the
 *  user disconnected from LAX gives the agent nothing, though its switch is kept. */
export function grantedConnectors(personal: PersonalAgentBlock, connected: readonly Connector[] = connectedConnectors()): Connector[] {
  const on = new Set(personal.connectors ?? []);
  return connected.filter((connector) => on.has(connector.id));
}

/** Is `toolName` one a switched-on connector carries? */
export function connectorCarries(granted: readonly Connector[], toolName: string): boolean {
  return granted.some((connector) => connector.carries(toolName));
}

/**
 * Why this call may not go where it is going, or undefined. A connector's
 * raw API-request tool reaches only the API hosts of the HTTP integrations
 * switched on for the agent: without that, one switch would let the agent send
 * a request anywhere. Tools no connector carries are not judged here.
 */
export function connectorCallRefusal(granted: readonly Connector[], toolName: string, args: Record<string, unknown>): string | undefined {
  const carriers = granted.filter((connector) => connector.carries(toolName) && connector.apiHost);
  if (carriers.length === 0) return undefined;
  const hosts = new Set(carriers.map((connector) => connector.apiHost));
  for (const spec of destinationSpecsOf(toolName, args) ?? []) {
    if (spec.to !== "site") continue;
    const site = siteOf(args[spec.arg]);
    const host = site?.kind === "site" ? site.host : undefined;
    if (!host || !hosts.has(host)) {
      return `"${toolName}" may reach only the services switched on for this agent (${[...hosts].join(", ")}), not ${host ?? "that address"}`;
    }
  }
  return undefined;
}

/** Why the agent may not use this stored secret, or undefined: a personal
 *  agent uses only the secrets of its switched-on connectors. */
export function connectorSecretRefusal(granted: readonly Connector[], secretName: string): string | undefined {
  if (granted.some((connector) => connector.secrets.includes(secretName))) return undefined;
  return `the stored secret "${secretName}" belongs to no service switched on for this agent; the user switches services on in the agent's settings`;
}

/** The switches the user sent, checked: each names something connected now,
 *  or a switch the agent already had (so one for a since-disconnected service
 *  can still be turned off, or left as it was). */
export function parseConnectorGrants(value: unknown, current: readonly string[], connected: readonly Connector[] = connectedConnectors()): string[] | { error: string } {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) return { error: "connectors must be a list of connector ids" };
  const ids = [...new Set(value as string[])];
  if (ids.length > CONNECTORS_MAX) return { error: "too many connectors" };
  const known = new Set([...connected.map((connector) => connector.id), ...current]);
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) return { error: `not connected to LAX: ${unknown.join(", ")}` };
  return ids;
}
