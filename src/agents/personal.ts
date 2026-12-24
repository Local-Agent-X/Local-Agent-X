/**
 * Personal agents: the user's own standing teammates ("Steve", who handles
 * email and travel). Each is an ordinary agent definition in the one template
 * store, marked by its `personal` block, with one standing chat in the sidebar
 * and no project. Project teams (rosters, the Agents page) are a different use
 * of the same store.
 *
 * What this module owns: creating, changing and removing a personal agent, the
 * tools one starts with, and what its chat's prompt says about who it is. The
 * link from a chat to its agent is session/agent-binding.ts, which this module
 * feeds (`setBoundAgentSource`), so the tool registry can fence a bound chat
 * without importing the agent store.
 *
 * A personal agent starts with no connector and a browser signed in nowhere:
 * it reads memory and the web, keeps a step list, and holds the capabilities
 * the user ticked when making it (personal-capabilities.ts). Access is added
 * by the user, per agent.
 */
import { randomBytes } from "node:crypto";
import { AgentTemplateStore, type AgentTemplate } from "../agent-store/index.js";
import { byUserOrder } from "./personal-order.js";
import { agentBindings, setBoundAgentSource, type BoundAgentFreedoms } from "../session/agent-binding.js";
import { toolsTagged, type ToolRisk } from "../tool-registry.js";
import { forgetAgentNotes } from "../memory/agent-notes.js";
import { personalAgentIdentity } from "./personal-identity.js";
import { allowedToolMatcher } from "../tools/tool-search.js";
import { baseTools, parseAgentTools, parseCapabilityIds, toolsForCapabilities } from "./personal-capabilities.js";
import { FREEABLE_ACTIONS, type AgentFreedoms, type FreeableAction, type PersonalAgentBlock, type PersonalAgentHelper, type PersonalAgentJob } from "./types.js";
import { HelperError, helperToolNames, parseHelpers } from "./personal-helpers.js";
import { connectorCallRefusal, connectorCarries, connectorSecretRefusal, grantedConnectors, parseConnectorGrants, parseConnectorTools } from "./personal-connectors.js";
import type { Connector } from "../integrations/connectors.js";
import { forgetApprovalRecord } from "./approval-record.js";
import { browserCallRefusal, browserOf, browserToolNames, parseBlockedSites, parseBrowserMode } from "./personal-browser.js";
import { parseTrustedSites, readOnlyTrustedSites, sitesOfSources } from "./personal-trusted-sites.js";
import { parseTriggers } from "./job-trigger-parse.js";
import { avatarVersionOf } from "./personal-avatar.js";
import { parseAgentVoice } from "./personal-voice.js";

export type PersonalAgentTemplate = AgentTemplate & { personal: PersonalAgentBlock };

/** A personal agent as the app shows it. */
export interface PersonalAgentView {
  id: string;
  name: string;
  icon?: string;
  /** Its picture's version, when the user gave it one (personal-avatar.ts):
   *  GET /api/personal-agents/<id>/avatar draws it. */
  avatar?: string;
  /** The voice it speaks in on a call (personal-voice.ts); absent, the user's. */
  voice?: string;
  description: string;
  instructions: string;
  /** Its standing chat; null only if the link was lost. */
  chatId: string | null;
  jobs: PersonalAgentJob[];
  /** The connectors switched on for it, connected to LAX or not. */
  connectors: string[];
  /** For a connector whose actions the user narrowed, the tools it keeps. */
  connectorTools: Record<string, string[]>;
  /** What it may do without asking; empty for an agent that drafts and waits. */
  freed: AgentFreedoms;
  /** Whose sign-ins its browser carries. */
  browser: "own" | "shared";
  /** The sites the user took away from it on the shared sign-ins. */
  blockedSites: string[];
  /** The sites it may learn from without asking (personal-trusted-sites.ts). */
  trustedSites: string[];
  /** Present when the user turned off its saving to its own notes without
   *  asking (agents/types.ts); absent, the default, it keeps them freely. */
  notesAskFirst?: true;
  /** Present when the user put it in command (agents/types.ts). */
  inCommand?: true;
  /** Its helper scripts, each with the contents the user approved. */
  helpers: PersonalAgentHelper[];
  /** The tools it holds of its own (personal-capabilities.ts): its starting
   *  kit and the capabilities the user gave it. Connectors, its browser and
   *  its helpers add theirs on top. */
  tools: string[];
  /** Which state of the record this is: different after every change to it. A
   *  change sent back with it as `baseVersion` is refused once it is stale
   *  (personal-agent-save.ts). */
  version: string;
}

export class PersonalAgentError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message); }
}

const NAME_MAX = 60;
const TEXT_MAX = 2000;
/** An assistant's full instructions (a calendar keeper's rules run to ~8,000
 *  characters); every turn of its chat carries them. */
export const INSTRUCTIONS_MAX = 32_000;
const JOBS_MAX = 12;

export function isPersonalAgent(template: AgentTemplate | null | undefined): template is PersonalAgentTemplate {
  return !!template?.personal;
}

function viewOf(template: PersonalAgentTemplate): PersonalAgentView {
  return {
    id: template.id,
    name: template.name,
    ...(template.icon ? { icon: template.icon } : {}),
    ...withAvatar(template.id),
    ...(template.personal.voice ? { voice: template.personal.voice } : {}),
    description: template.description,
    instructions: template.systemPrompt,
    chatId: agentBindings().chatOf(template.id),
    jobs: template.personal.jobs,
    connectors: template.personal.connectors ?? [],
    connectorTools: template.personal.connectorTools ?? {},
    freed: template.personal.freed ?? {},
    browser: template.personal.browser === "shared" ? "shared" : "own",
    blockedSites: template.personal.blockedSites ?? [],
    trustedSites: template.personal.trustedSites ?? [],
    ...(template.personal.notesAskFirst === true ? { notesAskFirst: true as const } : {}),
    ...(template.personal.inCommand === true ? { inCommand: true as const } : {}),
    helpers: template.personal.helpers ?? [],
    tools: template.allowedTools,
    version: String(template.updatedAt),
  };
}

function withAvatar(agentId: string): { avatar?: string } {
  const avatar = avatarVersionOf(agentId);
  return avatar ? { avatar } : {};
}

export function listPersonalAgents(store = AgentTemplateStore.getInstance()): PersonalAgentView[] {
  // In the order the user put them in, the same on the desktop and the phone (personal-order.ts).
  return store.list().filter(isPersonalAgent).sort(byUserOrder).map(viewOf);
}

function text(value: unknown, what: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new PersonalAgentError(`${what} is required`, 400);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new PersonalAgentError(`${what} is too long (${max} characters at most)`, 400);
  return trimmed;
}

const jobId = (): string => `job-${randomBytes(4).toString("hex")}`;

function parseInstructions(value: unknown): string {
  if (typeof value !== "string") throw new PersonalAgentError("instructions are text", 400);
  if (value.trim().length > INSTRUCTIONS_MAX) throw new PersonalAgentError(`instructions are too long (${INSTRUCTIONS_MAX} characters at most)`, 400);
  return value.trim();
}

/** `name` as the role slug orchestrators resolve an agent by. */
function roleSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "assistant";
}

/** What the agent's jobs say it is for: its one-line description, which other
 *  agents read to decide who can help. */
function describeJobs(jobs: readonly PersonalAgentJob[]): string {
  return jobs.map((job) => job.purpose).join(" ");
}

function parseJobs(value: unknown): PersonalAgentJob[] {
  if (!Array.isArray(value) || value.length === 0) throw new PersonalAgentError("an agent needs at least one job", 400);
  if (value.length > JOBS_MAX) throw new PersonalAgentError(`an agent holds ${JOBS_MAX} jobs at most`, 400);
  return value.map((raw) => {
    const job = (raw ?? {}) as Record<string, unknown>;
    const purpose = text(job.purpose, "a job's purpose", TEXT_MAX);
    const schedule = typeof job.schedule === "string" ? job.schedule.trim() : "";
    if (schedule.length > 120) throw new PersonalAgentError("a job's schedule is too long", 400);
    if (job.connectors !== undefined && (!Array.isArray(job.connectors) || job.connectors.some((id) => typeof id !== "string"))) {
      throw new PersonalAgentError("a job's connectors must be a list of connector ids", 400);
    }
    const triggers = parseTriggers(job.triggers);
    return {
      id: typeof job.id === "string" && /^job-[a-f0-9]{8}$/.test(job.id) ? job.id : jobId(),
      name: typeof job.name === "string" && job.name.trim() ? text(job.name, "a job's name", NAME_MAX) : purpose.slice(0, NAME_MAX),
      purpose,
      ...(Array.isArray(job.connectors) ? { connectors: [...new Set(job.connectors as string[])] } : {}),
      ...(job.freed !== undefined ? { freed: { actions: parseActions((job.freed as { actions?: unknown } | null)?.actions ?? []) } } : {}),
      ...(schedule ? { schedule } : {}),
      ...(triggers && triggers.length > 0 ? { triggers } : {}),
      ...((schedule || triggers?.length) && job.paused === true ? { paused: true } : {}),
    };
  });
}

/** The kinds of action in `value` that can be freed, each once; throws on anything else. */
function parseActions(value: unknown): FreeableAction[] {
  if (!Array.isArray(value) || value.some((action) => !(FREEABLE_ACTIONS as readonly unknown[]).includes(action))) {
    throw new PersonalAgentError(`an agent can be set free for: ${FREEABLE_ACTIONS.join(", ")}`, 400);
  }
  return [...new Set(value as FreeableAction[])];
}

/** What the user set this agent free to do, checked. Each of the three
 *  switches is its own yes: none is implied by another or by `actions`. */
function parseFreedoms(value: unknown): AgentFreedoms {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PersonalAgentError("freed must be an object", 400);
  const freed = value as Record<string, unknown>;
  for (const key of ["delete", "firstContact", "privateToPublic"] as const) {
    if (freed[key] !== undefined && typeof freed[key] !== "boolean") throw new PersonalAgentError(`${key} is on or off`, 400);
  }
  return {
    ...(freed.actions !== undefined ? { actions: parseActions(freed.actions) } : {}),
    ...(freed.delete === true ? { delete: true } : {}),
    ...(freed.firstContact === true ? { firstContact: true } : {}),
    ...(freed.privateToPublic === true ? { privateToPublic: true } : {}),
  };
}

/** What a session of this agent may do without asking: what the agent is
 *  free to do everywhere, and, in a background run for one job, that job's. */
export function freedomsFor(personal: PersonalAgentBlock, jobId?: string): BoundAgentFreedoms {
  const agent = personal.freed ?? {};
  const job = jobId ? personal.jobs.find((candidate) => candidate.id === jobId)?.freed : undefined;
  const risks: ToolRisk[] = [...new Set([...(agent.actions ?? []), ...(job?.actions ?? [])])];
  if (agent.delete) risks.push("destructive");
  return { risks, firstContact: agent.firstContact === true, privateToPublic: agent.privateToPublic === true, ...(personal.inCommand === true ? { inCommand: true } : {}) };
}

/** The connectors a session of this agent holds: all that are switched on, or,
 *  in a background run for one job that names its own, those of them. */
export function connectorsFor(personal: PersonalAgentBlock, jobId?: string): Connector[] {
  const granted = grantedConnectors(personal);
  const job = jobId ? personal.jobs.find((candidate) => candidate.id === jobId) : undefined;
  return job?.connectors ? granted.filter((connector) => job.connectors!.includes(connector.id)) : granted;
}

/** The tools a new agent starts with: its starting kit, plus the
 *  capabilities the user ticked on the New agent card. */
function startingTools(capabilities: unknown): string[] {
  if (capabilities === undefined) return baseTools();
  const ids = parseCapabilityIds(capabilities);
  if (!Array.isArray(ids)) throw new PersonalAgentError(ids.error, 400);
  return toolsForCapabilities(ids);
}

/**
 * Create a personal agent and bind `chatId` as its standing chat. The caller
 * has saved that chat (routes/agents/personal.ts): this module has no session
 * store. Throws PersonalAgentError(409) when the name is taken.
 */
export function createPersonalAgent(
  input: { name: unknown; job: unknown; icon?: unknown; instructions?: unknown; capabilities?: unknown; chatId: string },
  store = AgentTemplateStore.getInstance(),
): PersonalAgentView {
  const name = text(input.name, "name", NAME_MAX);
  const purpose = text(input.job, "what the agent's job is", TEXT_MAX);
  if (store.findByName(name)) throw new PersonalAgentError(`An agent named "${name}" already exists`, 409);
  const jobs: PersonalAgentJob[] = [{ id: jobId(), name: purpose.slice(0, NAME_MAX), purpose }];
  const template = store.create({
    name,
    role: roleSlug(name),
    description: describeJobs(jobs),
    systemPrompt: input.instructions === undefined ? "" : parseInstructions(input.instructions),
    allowedTools: startingTools(input.capabilities),
    ...(typeof input.icon === "string" && input.icon.trim() ? { icon: input.icon.trim().slice(0, 8) } : {}),
    personal: { jobs, chatId: input.chatId },
  }) as PersonalAgentTemplate;
  agentBindings().set(input.chatId, template.id);
  return viewOf(template);
}

/** Change what the user may change: who the agent is, its jobs, its tools
 *  (only those personal-capabilities.ts allows), and which connectors are
 *  switched on for it. The caller is the user: routes/agents/personal.ts
 *  refuses an agent, and agent_change applies only what the user approved.
 *  `baseVersion` is checked before this, in personal-agent-save.ts, and is
 *  never part of the record. */
export function updatePersonalAgent(
  id: string,
  patch: { name?: unknown; icon?: unknown; instructions?: unknown; jobs?: unknown; tools?: unknown; connectors?: unknown; connectorTools?: unknown; helpers?: unknown; freed?: unknown; browser?: unknown; blockedSites?: unknown; trustedSites?: unknown; notesAskFirst?: unknown; inCommand?: unknown; voice?: unknown; baseVersion?: unknown },
  store = AgentTemplateStore.getInstance(),
): PersonalAgentView {
  const current = store.get(id);
  if (!isPersonalAgent(current)) throw new PersonalAgentError("No such agent", 404);
  const next: Partial<AgentTemplate> = {};
  let personal = current.personal;
  if (patch.tools !== undefined) {
    const tools = parseAgentTools(patch.tools);
    if (!Array.isArray(tools)) throw new PersonalAgentError(tools.error, 400);
    next.allowedTools = tools;
  }
  if (patch.connectors !== undefined) {
    const connectors = parseConnectorGrants(patch.connectors, current.personal.connectors ?? []);
    if (!Array.isArray(connectors)) throw new PersonalAgentError(connectors.error, 400);
    personal = { ...personal, connectors };
    next.personal = personal;
  }
  if (patch.connectorTools !== undefined) {
    const connectorTools = parseConnectorTools(patch.connectorTools, personal.connectors ?? []);
    if ("error" in connectorTools) throw new PersonalAgentError(String(connectorTools.error), 400);
    personal = { ...personal, connectorTools };
    next.personal = personal;
  }
  if (patch.freed !== undefined) {
    personal = { ...personal, freed: parseFreedoms(patch.freed) };
    next.personal = personal;
  }
  if (patch.browser !== undefined) {
    const browser = parseBrowserMode(patch.browser);
    if (typeof browser !== "string") throw new PersonalAgentError(browser.error, 400);
    personal = { ...personal, browser };
    next.personal = personal;
  }
  if (patch.blockedSites !== undefined) {
    const blockedSites = parseBlockedSites(patch.blockedSites);
    if (!Array.isArray(blockedSites)) throw new PersonalAgentError(blockedSites.error, 400);
    personal = { ...personal, blockedSites };
    next.personal = personal;
  }
  if (patch.trustedSites !== undefined) {
    const trustedSites = parseTrustedSites(patch.trustedSites);
    if (!Array.isArray(trustedSites)) throw new PersonalAgentError(trustedSites.error, 400);
    personal = { ...personal, trustedSites };
    next.personal = personal;
  }
  for (const key of ["notesAskFirst", "inCommand"] as const) {
    if (patch[key] === undefined) continue;
    if (typeof patch[key] !== "boolean") throw new PersonalAgentError(`${key} is on or off`, 400);
    const { [key]: _was, ...rest } = personal;
    personal = patch[key] ? { ...rest, [key]: true } : rest;
    next.personal = personal;
  }
  if (patch.voice !== undefined) {
    const voice = parseAgentVoice(patch.voice);
    if (typeof voice !== "string") throw new PersonalAgentError(voice.error, 400);
    const { voice: _was, ...rest } = personal;
    personal = voice ? { ...rest, voice } : rest;
    next.personal = personal;
  }
  if (patch.helpers !== undefined) {
    // Saving a helper is the user's approval of the script as it is now.
    try { personal = { ...personal, helpers: parseHelpers(patch.helpers) }; } catch (e) {
      if (e instanceof HelperError) throw new PersonalAgentError(e.message, 400);
      throw e;
    }
    next.personal = personal;
  }
  if (patch.name !== undefined) {
    const name = text(patch.name, "name", NAME_MAX);
    const taken = store.findByName(name);
    if (taken && taken.id !== id) throw new PersonalAgentError(`An agent named "${name}" already exists`, 409);
    next.name = name;
    next.role = roleSlug(name);
  }
  if (patch.icon !== undefined) next.icon = typeof patch.icon === "string" ? patch.icon.trim().slice(0, 8) : "";
  if (patch.instructions !== undefined) {
    next.systemPrompt = parseInstructions(patch.instructions);
  }
  if (patch.jobs !== undefined) {
    const jobs = parseJobs(patch.jobs);
    next.personal = { ...personal, jobs };
    next.description = describeJobs(jobs);
  }
  return viewOf(store.update(id, next) as PersonalAgentTemplate);
}

/** Remove a personal agent. Its definition goes to the trash and its chat
 *  becomes an ordinary chat (the store's delete clears the binding). */
export function deletePersonalAgent(id: string, store = AgentTemplateStore.getInstance()): void {
  if (!isPersonalAgent(store.get(id))) throw new PersonalAgentError("No such agent", 404);
  store.delete(id);
  forgetApprovalRecord(id);
  forgetAgentNotes(id);
}

/** A generic template edit with what only this module may write taken out:
 *  the `personal` block for any template, and a personal agent's tools. */
export function withoutPersonalAgentFields(id: string, patch: Partial<AgentTemplate>, store = AgentTemplateStore.getInstance()): Partial<AgentTemplate> {
  const { personal: _personal, ...rest } = patch;
  if (!isPersonalAgent(store.get(id))) return rest;
  const { allowedTools: _tools, ...safe } = rest;
  return safe;
}

/** The tools every personal agent holds as its own: its notes, and asking
 *  another of the user's agents (personal-tools.ts). */
export function personalAgentOwnTools(): string[] {
  return toolsTagged("agent-notes", "agent-ask");
}

const notTheAgents = (toolName: string): string =>
  `"${toolName}" is not one of this agent's tools; the user chooses them in the agent's settings`;

/** Why this agent may not hold `toolName`, or, with `args`, make this call.
 *  It holds what it started with, its browser, and what its switched-on
 *  connectors carry (in a background run for one job, that job's connectors). */
export function personalAgentToolRefusal(template: AgentTemplate | null, toolName: string, args?: Record<string, unknown>, jobId?: string): string | undefined {
  if (!isPersonalAgent(template)) return notTheAgents(toolName);
  if (allowedToolMatcher(template.allowedTools)(toolName)) return undefined;
  if (browserToolNames().includes(toolName)) return args ? browserCallRefusal(template.personal, args) : undefined;
  if (personalAgentOwnTools().includes(toolName)) return undefined;
  if (helperToolNames(template.personal.helpers).includes(toolName)) return undefined;
  const granted = connectorsFor(template.personal, jobId);
  if (!connectorCarries(granted, toolName)) return notTheAgents(toolName);
  return args ? connectorCallRefusal(granted, toolName, args) : undefined;
}

setBoundAgentSource({
  toolRefusal: (agentId, toolName, args, jobId) => personalAgentToolRefusal(AgentTemplateStore.getInstance().get(agentId), toolName, args, jobId),
  secretRefusal(agentId, secretName, jobId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    return connectorSecretRefusal(isPersonalAgent(template) ? connectorsFor(template.personal, jobId) : [], secretName);
  },
  connectors(agentId, jobId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    return isPersonalAgent(template) ? connectorsFor(template.personal, jobId).map((connector) => connector.id) : [];
  },
  mailboxes(agentId, toolName, jobId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    if (!isPersonalAgent(template)) return [];
    return connectorsFor(template.personal, jobId).flatMap((connector) => connector.mailbox && connector.carries(toolName) ? [connector.mailbox] : []);
  },
  identity(agentId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    return isPersonalAgent(template) ? personalAgentIdentity(template) : undefined;
  },
  freedoms(agentId, jobId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    return isPersonalAgent(template) ? freedomsFor(template.personal, jobId) : { risks: [], firstContact: false, privateToPublic: false };
  },
  browser(agentId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    return isPersonalAgent(template) ? browserOf(template.personal) : undefined;
  },
  notesFree(agentId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    return isPersonalAgent(template) && template.personal.notesAskFirst !== true;
  },
  readOnlyTrusted(agentId, sources) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    return isPersonalAgent(template) && readOnlyTrustedSites(template.personal.trustedSites ?? [], sources);
  },
  trustableSites(agentId, sources) {
    return isPersonalAgent(AgentTemplateStore.getInstance().get(agentId)) ? sitesOfSources(sources) : undefined;
  },
  trustSites(agentId, sites) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    if (!isPersonalAgent(template)) return;
    updatePersonalAgent(agentId, { trustedSites: [...(template.personal.trustedSites ?? []), ...sites] });
    // An open settings menu shows the new list.
    void Promise.all([import("../chat-ws/index.js"), import("./personal-agent-save.js")])
      .then(([ws, save]) => ws.broadcastAll(save.PERSONAL_AGENTS_CHANGED_FRAME))
      .catch(() => { /* no socket server in tests; the menu reads the list when it opens */ });
  },
  label(agentId, jobId) {
    const template = AgentTemplateStore.getInstance().get(agentId);
    if (!isPersonalAgent(template)) return undefined;
    const job = jobId ? template.personal.jobs.find((candidate) => candidate.id === jobId)?.name : undefined;
    return { name: template.name, ...(template.icon ? { icon: template.icon } : {}), ...(job ? { job } : {}) };
  },
});

/** For agents/personal-convert.ts, which makes a saved agent a personal agent with these same rules. */
export { text as personalCheckedText, jobId as newPersonalJobId, parseInstructions as parsePersonalInstructions, describeJobs as describePersonalJobs, viewOf as personalAgentViewOf, NAME_MAX as PERSONAL_NAME_MAX, TEXT_MAX as PERSONAL_TEXT_MAX };
