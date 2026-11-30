// What a remote MCP server may offer the agent: the tools it listed at its
// first successful connect, pinned by fingerprint (name, description, input
// schema, annotations). A server is someone else's code, run elsewhere, and
// can change what a tool says or does between two connects; a description is
// read by the model as instructions, so a changed one is a new prompt.
//
// A later listing (a reconnect, or the server's tools/list_changed) is judged
// against the pin. A tool that is new, or whose description, schema or
// annotations changed, is held back: the server stays connected with only the
// tools the user already accepted, and its row says "tools changed — review"
// until the user accepts the new listing in Settings. A removed tool is gone
// at once, from the listing and from the pin.
//
// Only the tools the listing's screen offers (remote-tools.ts: a name a model
// can call, a schema it can be handed) are judged here, pinned or accepted.
// The ones it held are never offered, whatever the user accepts; the review
// lists them as the screen shows them (a cut name, the reason), so a raw name
// is never logged or shown.
//
// Every remote server is pinned, whoever added it: the entry's `origin` is
// advisory (types.ts MCPServerOrigin), so it is never read here. The pins live
// in the shared machine-local ledger (src/local-grants/), one file under the
// data dir, cleared when the server is removed.
import { createHash } from "node:crypto";

import { fingerprintLedger } from "../local-grants/fingerprint-ledger.js";
import type { MCPHeldTool } from "./remote-tools.js";
import type { MCPTool } from "./types.js";

/** A tool's parts, each by its fingerprint. */
interface PinnedTool {
  description: string;
  inputSchema: string;
  annotations: string;
}

interface ToolPinDetail {
  tools: Record<string, PinnedTool>;
}

const ledger = fingerprintLedger<ToolPinDetail>("mcp-tool-pins.json");

/** A part of a tool that changed since it was pinned. */
export type MCPToolPart = keyof PinnedTool;

/** What a listing adds or changes against the pin, for the user to review. */
export interface MCPToolReview {
  /** Tools the pin does not hold. */
  added: string[];
  /** Pinned tools that now read differently, with what changed. */
  changed: Array<{ name: string; parts: MCPToolPart[] }>;
  /** Tools never offered, whatever the user accepts: the model cannot be handed them as listed. As the screen shows them. */
  unusable: MCPHeldTool[];
  /** The whole listing under review, by fingerprint. Accepting names it, so what is pinned is what the user saw. */
  listing: string;
}

export interface MCPToolPinVerdict {
  /** The tools the agent may see: those the pin holds, unchanged. */
  visible: MCPTool[];
  /** What waits for the user, or null when nothing does. */
  review: MCPToolReview | null;
}

const PARTS: readonly MCPToolPart[] = ["description", "inputSchema", "annotations"];

/** True when a review holds something the user can accept, not only tools that are never offered. */
export function mcpToolReviewAwaitsUser(review: MCPToolReview): boolean {
  return review.added.length > 0 || review.changed.length > 0;
}

/** JSON with every object's keys in order, so the same value always hashes the same. */
function sortedKeysJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedKeysJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${sortedKeysJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const hash = (value: unknown): string => createHash("sha256").update(sortedKeysJson(value)).digest("hex");

/** A listing's tools by fingerprint, keys in order: two listings of the same tools match. */
export function mcpToolListFingerprint(tools: readonly MCPTool[]): string {
  return hash(tools);
}

function pinnedTool(tool: MCPTool): PinnedTool {
  return { description: hash(tool.description ?? ""), inputSchema: hash(tool.inputSchema ?? null), annotations: hash(tool.annotations ?? null) };
}

/**
 * The pinned tools, or null when the server has no pin yet. A pin whose
 * detail does not match its own fingerprint (an edited file) holds nothing:
 * every tool then waits for review, rather than the edit choosing them.
 */
function readPin(dataDir: string, serverName: string): Record<string, PinnedTool> | null {
  const entry = ledger.approval(dataDir, serverName);
  if (!entry) return null;
  const pinned: Record<string, PinnedTool> = Object.create(null);
  const tools = entry.detail?.tools;
  if (!tools || typeof tools !== "object" || entry.fingerprint !== hash(tools)) return pinned;
  return Object.assign(pinned, tools);
}

function writePin(dataDir: string, serverName: string, tools: Record<string, PinnedTool>): void {
  ledger.set(dataDir, serverName, hash(tools), { tools });
}

function changedParts(pinned: PinnedTool, now: PinnedTool): MCPToolPart[] {
  return PARTS.filter(part => pinned[part] !== now[part]);
}

/**
 * Judges a remote server's listing against its pin: `offered`, the tools its
 * screen offers, as the server listed them; `unusable`, the ones it held. With
 * no pin, the offered tools are pinned and all visible (the first successful
 * connect). Otherwise a removed tool leaves the pin now, and a new or changed
 * tool is held back for review. A held tool is only listed, either way.
 */
export function judgeMcpToolList(dataDir: string, serverName: string, offered: readonly MCPTool[], unusable: readonly MCPHeldTool[] = []): MCPToolPinVerdict {
  const tools = [...offered];
  const pin = readPin(dataDir, serverName);
  const now = new Map(tools.map(t => [t.name, pinnedTool(t)]));
  // The held names count too, so a change to them alone is a new review.
  const listing = (): string => hash({ tools: Object.fromEntries(now), unusable });
  if (pin === null) {
    acceptMcpToolList(dataDir, serverName, tools);
    return { visible: [...tools], review: unusable.length > 0 ? { added: [], changed: [], unusable: [...unusable], listing: listing() } : null };
  }
  const kept = Object.fromEntries(Object.entries(pin).filter(([name]) => now.has(name)));
  if (Object.keys(kept).length !== Object.keys(pin).length) writePin(dataDir, serverName, kept);
  const added: string[] = [];
  const changed: MCPToolReview["changed"] = [];
  const visible: MCPTool[] = [];
  for (const tool of tools) {
    const pinned = Object.hasOwn(kept, tool.name) ? kept[tool.name] : undefined;
    if (!pinned) { if (!added.includes(tool.name)) added.push(tool.name); continue; }
    const parts = changedParts(pinned, now.get(tool.name)!);
    if (parts.length > 0) changed.push({ name: tool.name, parts });
    else visible.push(tool);
  }
  if (added.length === 0 && changed.length === 0 && unusable.length === 0) return { visible, review: null };
  return { visible, review: { added, changed, unusable: [...unusable], listing: listing() } };
}

/** The user accepted this listing: the tools its screen offers become the pin, whole. */
export function acceptMcpToolList(dataDir: string, serverName: string, offered: readonly MCPTool[]): void {
  // No prototype: a tool named "__proto__" is an ordinary key.
  const pinned: Record<string, PinnedTool> = Object.create(null);
  for (const tool of offered) pinned[tool.name] = pinnedTool(tool);
  writePin(dataDir, serverName, pinned);
}

/** The server was removed: its pin goes with it, so one added later under the name is judged afresh. */
export function clearMcpToolPin(dataDir: string, serverName: string): void {
  if (ledger.approval(dataDir, serverName)) ledger.set(dataDir, serverName, null);
}

/** One line for the user: what a review holds. */
export function describeMcpToolReview(review: MCPToolReview): string {
  const parts: string[] = [];
  if (review.added.length > 0) parts.push(`new: ${review.added.join(", ")}`);
  for (const c of review.changed) parts.push(`${c.name} changed its ${c.parts.map(p => (p === "inputSchema" ? "input schema" : p)).join(" and ")}`);
  if (review.unusable.length > 0) parts.push(`never offered: ${review.unusable.map(h => `${h.name} (${h.reason})`).join(", ")}`);
  return parts.join("; ");
}
