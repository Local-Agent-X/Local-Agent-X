/**
 * What a personal agent can be given, as the user sees it: a dozen plain
 * capabilities ("Read files", "Office documents"), each the tools of some tool
 * tags (tool-policy/tool-tags.ts). The tags already say what every tool is for
 * and every kit chooses by them, so a capability is a name for a set of tags,
 * never a second list of tools.
 *
 * An agent's tools stay a plain list on its record (`allowedTools`, which the
 * fence in personal.ts reads). This module answers which tools may be on that
 * list, which capability each belongs to, and what a set of capabilities
 * grants. The starting kit (PERSONAL_AGENT_BASE_KIT) is always held.
 *
 * Left out on purpose: storing or listing secrets, installing updates, the
 * project-team tools (issues, team, briefs), scheduling missions (an agent's
 * jobs are its schedule), and the browser (the agent's own browser is its
 * settings' Browser section).
 */
import { policyRowOf, toolsTagged } from "../tool-registry.js";
import type { ToolTag } from "../tool-policy/tool-tags.js";
import { selectTools, type ToolSelection } from "../tools/tool-kits.js";

export interface Capability {
  id: string;
  label: string;
  /** One line on what it lets the agent do, for the settings and the picker. */
  help: string;
  tags: readonly ToolTag[];
  /** Held by every personal agent: shown on, and never switched off. */
  base?: true;
  /** Undoes an agent's fences if held: never ticked for the user by a model's
   *  pick, only by the user's own tick. */
  sensitive?: true;
}

/** What every personal agent starts with, chosen by purpose. */
export const PERSONAL_AGENT_BASE_KIT: ToolSelection = {
  tags: ["memory-search", "web-search", "web-read", "tasks"],
  plus: {
    tool_search: "loads another of the agent's own tools by name or purpose; it can load nothing the agent does not hold",
  },
};

export const CAPABILITIES: readonly Capability[] = [
  { id: "web", label: "Search and read the web", help: "Look things up and read pages.", tags: ["web-search", "web-read"], base: true },
  { id: "memory", label: "Look things up in your memory", help: "Recall what you have told LAX.", tags: ["memory-search"], base: true },
  { id: "tasks", label: "Keep a step list", help: "Track the steps of a longer job.", tags: ["tasks"], base: true },
  { id: "remember", label: "Save facts to your memory", help: "Keep, correct or forget a fact about you.", tags: ["memory-facts"] },
  { id: "files-read", label: "Read files", help: "Open and search files on this computer.", tags: ["file-read", "file-search"] },
  { id: "files-write", label: "Write and edit files", help: "Create files and change them.", tags: ["file-write", "file-edit"] },
  { id: "files-delete", label: "Delete files", help: "Remove a file (it can be restored).", tags: ["file-delete"] },
  { id: "office", label: "Office documents", help: "Make and read spreadsheets, documents, decks and PDFs.", tags: ["office-doc"] },
  { id: "images", label: "See and make images", help: "Look at images, make or edit them, read the text in them.", tags: ["image-view", "image"] },
  { id: "media", label: "Video and audio", help: "Make or watch videos, transcribe recordings.", tags: ["video", "audio"] },
  { id: "http", label: "Call web APIs", help: "Send requests to an API directly.", tags: ["http-api"] },
  { id: "workers", label: "Start worker agents", help: "Hand a piece of work to a worker run.", tags: ["delegation"] },
  { id: "apps", label: "Build apps and pages", help: "Make a page or app you open in LAX.", tags: ["app-build"] },
  { id: "device", label: "Drive a phone or emulator", help: "Install, tap, type and take screenshots on a device.", tags: ["device"], sensitive: true },
  { id: "shell", label: "Run commands on this computer", help: "A shell: it can reach any file, key or site this computer can.", tags: ["shell", "process"], sensitive: true },
];

const BY_ID = new Map(CAPABILITIES.map((capability) => [capability.id, capability]));

/** The tools every personal agent holds. */
export function baseTools(): string[] {
  return selectTools(PERSONAL_AGENT_BASE_KIT);
}

/** The tools a capability grants. */
export function capabilityTools(capability: Capability): string[] {
  return toolsTagged(...capability.tags);
}

/** Every tool a personal agent may be given, in capability order. */
export function grantableTools(): string[] {
  return [...new Set([...baseTools(), ...CAPABILITIES.flatMap(capabilityTools)])];
}

/** The capability ids in `value`, each once; an error for anything else. */
export function parseCapabilityIds(value: unknown): string[] | { error: string } {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !BY_ID.has(id))) {
    return { error: `capabilities are some of: ${CAPABILITIES.map((capability) => capability.id).join(", ")}` };
  }
  return [...new Set(value as string[])];
}

/** The tools a set of capabilities grants, the starting kit included. */
export function toolsForCapabilities(ids: readonly string[]): string[] {
  const chosen = ids.map((id) => BY_ID.get(id)).filter((capability): capability is Capability => !!capability);
  return [...new Set([...baseTools(), ...chosen.flatMap(capabilityTools)])];
}

/** An agent's tool list as the user set it, checked: only grantable tools, the
 *  starting kit always among them. An error names what cannot be given. */
export function parseAgentTools(value: unknown): string[] | { error: string } {
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string")) return { error: "tools must be a list of tool names" };
  const grantable = new Set(grantableTools());
  const refused = (value as string[]).filter((name) => !grantable.has(name));
  if (refused.length > 0) return { error: `A personal agent cannot be given: ${[...new Set(refused)].join(", ")}` };
  return [...new Set([...baseTools(), ...(value as string[])])];
}

export interface CapabilityView {
  id: string;
  label: string;
  help: string;
  base: boolean;
  sensitive: boolean;
  tools: Array<{ name: string; does: string }>;
}

/** The capabilities with their tools, for the settings' Tools section and the
 *  New agent picker. A capability with no tool on this install is left out. */
export function capabilityCatalog(): CapabilityView[] {
  return CAPABILITIES.map((capability) => ({
    id: capability.id,
    label: capability.label,
    help: capability.help,
    base: capability.base === true,
    sensitive: capability.sensitive === true,
    tools: capabilityTools(capability).map((name) => ({ name, does: policyRowOf(name)?.blurb?.does ?? "" })),
  })).filter((view) => view.tools.length > 0);
}

/** A capability by id, or undefined. */
export function capabilityById(id: string): Capability | undefined {
  return BY_ID.get(id);
}
