/**
 * Which personal agent a chat belongs to. A personal agent (agents/personal.ts)
 * has one standing chat; this file is the one record of that link, and the
 * one answer every gate reads to learn whose chat a session is.
 *
 * Kept beside the transcript, not in it, for the reason the model pin is
 * (session/model-pin.ts): a turn rewrites the whole session log from the copy
 * it loaded, so a field written into the log mid-turn would be lost.
 *
 * A bound chat reaches only its agent's tools. This module is a leaf (the tool
 * registry reads it), so it cannot import the agent store: the agents module
 * registers what an agent holds (`setBoundAgentSource`). A bound chat whose
 * agent is gone, or with no source registered, reaches nothing: the fence
 * fails shut, never open.
 */
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore, type JsonStore } from "../util/json-store.js";
import { isPinnableSessionId } from "./model-pin.js";
import type { ToolRisk } from "../tool-registry.js";

export interface AgentBinding {
  agentId: string;
  boundAt: string;
  /** Present on a background run's session (`agent-<runId>`), absent on the
   *  agent's standing chat. `jobId` is the job the run is for, when it is for
   *  one: the run then holds only that job's connectors. */
  run?: { jobId?: string };
  /** Present on an app's thread that runs as this agent (server/app-chat-turn.ts):
   *  the app's own conversation with it, never its standing chat. */
  app?: { appId: string };
  /** Present on a chat the user went on in from another of this agent's (a fork,
   *  a handoff, a summary in a new chat: session/chat-goes-on.ts), absent on its
   *  standing chat. It is under the agent's limits and has none of its freedoms
   *  (freeingSource). `connectors`: the first was a run for one job that names
   *  its own: that list itself, since the job may be changed or deleted. */
  continues?: { connectors?: readonly string[] };
}

/** Is this the agent's one standing chat, and not a run, an app's thread or a
 *  chat that went on from another? */
export function isStandingChat(binding: AgentBinding): boolean {
  return !binding.run && !binding.app && !binding.continues;
}

/** The connectors a session is held to, of all its agent's: those of one job, by
 *  its id, or these. Undefined: all of them. */
export type ConnectorScope = string | readonly string[];
const scopeOf = (binding: AgentBinding): ConnectorScope | undefined => binding.run?.jobId ?? binding.continues?.connectors;

/** The connectors to keep with a chat that goes on from this one: those its job
 *  names, connected at the moment or not. Undefined, for the agent's own as they
 *  are at each time, when there is no job or the job names none. A job that is
 *  gone cannot say what it named, so the chat holds none. */
function connectorsToKeep(first: AgentBinding): readonly string[] | undefined {
  if (first.run?.jobId === undefined) return first.continues?.connectors;
  return source?.jobConnectors ? source.jobConnectors(first.agentId, first.run.jobId) : [];
}

/** A run's binding is kept after the run ends, so a call the user approves
 *  from the inbox later still runs as that agent; then it is dropped. */
const RUN_BINDING_KEPT_MS = 14 * 24 * 60 * 60 * 1000;

interface BindingFile extends Record<string, unknown> {
  bindings: Record<string, AgentBinding>;
}

/** How long a read of the file is reused. Every tool of every chat's schema asks
 *  whether its session is bound, so the file is not re-read per tool; a write
 *  in this process is seen at once, one from another process within this. */
const REREAD_AFTER_MS = 1000;

export function createAgentBindingStore(file: string | (() => string)) {
  const store: JsonStore<BindingFile> = createJsonStore<BindingFile>(file, { defaults: () => ({ bindings: {} }) });
  let held: { at: number; bindings: Record<string, AgentBinding> } | null = null;
  const bindings = (): Record<string, AgentBinding> => {
    if (!held || Date.now() - held.at >= REREAD_AFTER_MS) held = { at: Date.now(), bindings: store.load().bindings };
    return held.bindings;
  };
  const change = (fn: (draft: Record<string, AgentBinding>) => void): void => {
    held = { at: Date.now(), bindings: store.mutate((draft) => { fn(draft.bindings); return draft.bindings; }) };
  };
  return {
    get(sessionId: string): AgentBinding | null {
      if (!isPinnableSessionId(sessionId)) return null;
      return bindings()[sessionId] ?? null;
    },
    /** The agent's standing chat, or null. */
    chatOf(agentId: string): string | null {
      const found = Object.entries(bindings()).find(([, binding]) => binding.agentId === agentId && isStandingChat(binding));
      return found ? found[0] : null;
    },
    /** Bind a background run's session to its agent (and its job). Runs
     *  bound long ago are dropped in the same write. */
    setRun(sessionId: string, agentId: string, jobId?: string): AgentBinding {
      if (!isPinnableSessionId(sessionId)) throw new Error("invalid session id");
      const record: AgentBinding = { agentId, boundAt: new Date().toISOString(), run: jobId ? { jobId } : {} };
      const oldest = Date.now() - RUN_BINDING_KEPT_MS;
      change((draft) => {
        for (const [id, binding] of Object.entries(draft)) {
          if (binding.run && Date.parse(binding.boundAt) < oldest) delete draft[id];
        }
        draft[sessionId] = record;
      });
      return record;
    },
    /** Bind an app's thread to the agent it talks to. */
    setAppThread(sessionId: string, agentId: string, appId: string): AgentBinding {
      if (!isPinnableSessionId(sessionId)) throw new Error("invalid session id");
      const record: AgentBinding = { agentId, boundAt: new Date().toISOString(), app: { appId } };
      change((draft) => { draft[sessionId] = record; });
      return record;
    },
    /** The user goes on in `nextId` from one of an agent's sessions: the same
     *  agent there too, never as its standing chat. Nothing for a session that
     *  is no agent's. */
    setContinued(nextId: string, firstId: string): void {
      const first = bindings()[firstId];
      if (!first) return;
      if (!isPinnableSessionId(nextId)) throw new Error("invalid session id");
      const connectors = connectorsToKeep(first);
      change((draft) => { draft[nextId] = { agentId: first.agentId, boundAt: new Date().toISOString(), continues: connectors ? { connectors } : {} }; });
    },
    set(sessionId: string, agentId: string): AgentBinding {
      if (!isPinnableSessionId(sessionId)) throw new Error("invalid session id");
      const record: AgentBinding = { agentId, boundAt: new Date().toISOString() };
      change((draft) => { draft[sessionId] = record; });
      return record;
    },
    /** Drop one session's binding: that chat becomes an ordinary one. */
    unbind(sessionId: string): void {
      if (!bindings()[sessionId]) return;
      change((draft) => { delete draft[sessionId]; });
    },
    /** Drop every session bound to `agentId`: its chat becomes an ordinary one. */
    clearAgent(agentId: string): void {
      if (!Object.values(store.load().bindings).some((binding) => binding.agentId === agentId)) return;
      change((draft) => {
        for (const [sessionId, binding] of Object.entries(draft)) {
          if (binding.agentId === agentId) delete draft[sessionId];
        }
      });
    },
  };
}

export type AgentBindingStore = ReturnType<typeof createAgentBindingStore>;

let instance: AgentBindingStore | null = null;

/** The bindings under the LAX data dir. */
export function agentBindings(): AgentBindingStore {
  instance ??= createAgentBindingStore(() => join(getLaxDir(), "session-agent-bindings.json"));
  return instance;
}

/** Test-only: point the bindings at another file, or back at the data dir. */
export function _setAgentBindingsForTest(store: AgentBindingStore | null): void {
  instance = store;
}

/** What the agents module knows about a personal agent. Each answer for an
 *  agent that no longer exists is the refusing one. `scope` is set for a session
 *  held to some of the agent's connectors: a background run for one job, or a
 *  chat that went on from one. */
export interface BoundAgentSource {
  /** Why this agent may not hold this tool, or, given the call's arguments,
   *  make this call; undefined when it may. */
  toolRefusal(agentId: string, toolName: string, args?: Record<string, unknown>, scope?: ConnectorScope): string | undefined;
  /** Why this agent may not use this stored secret; undefined when it may. */
  secretRefusal(agentId: string, secretName: string, scope?: ConnectorScope): string | undefined;
  /** The connectors switched on for this agent (integrations/connectors.ts ids). */
  connectors(agentId: string, scope?: ConnectorScope): readonly string[];
  /** The connectors this job names as its own; undefined when it names none, and
   *  none at all ([]) for a job or an agent that is gone. */
  jobConnectors?(agentId: string, jobId: string): readonly string[] | undefined;
  /** The mailboxes (tools/email-config.ts ids) whose switch is on for this
   *  agent and lets it use this mail tool, in the order the user's mailboxes
   *  are listed. */
  mailboxes?(agentId: string, toolName: string, scope?: ConnectorScope): readonly string[];
  /** Who the agent is, as its chat's prompt says it; undefined when it is gone. */
  identity(agentId: string): string | undefined;
  /** The agent's name and icon, and the job's name when a run is for one, as
   *  the inbox shows who an item is from; undefined when the agent is gone. */
  label(agentId: string, jobId?: string): { name: string; icon?: string; job?: string } | undefined;
  /** What the user has let this agent do without asking (in a run for one job,
   *  that job's freedoms too). */
  freedoms(agentId: string, jobId?: string): BoundAgentFreedoms;
  /** The agent's browser. Absent, or for an agent that is gone: its own
   *  sign-ins, never the user's. */
  browser?(agentId: string): BoundAgentBrowser | undefined;
  /** Does the agent save to its own notes without asking? Absent, or for an
   *  agent that is gone: no. */
  notesFree?(agentId: string): boolean;
  /** Did a session that read these outside sources read only sites the user
   *  trusts this agent to learn from? Absent, or for an agent that is gone: no. */
  readOnlyTrusted?(agentId: string, sources: readonly string[]): boolean;
  /** The sites a save card in this agent's chat may offer to trust: each
   *  source's site, or undefined when any source is not a site (an email, a
   *  read that named none) or the agent is gone. */
  trustableSites?(agentId: string, sources: readonly string[]): string[] | undefined;
  /** Add these sites to the ones the user trusts this agent to learn from. */
  trustSites?(agentId: string, sites: readonly string[]): void;
}

/** A personal agent's browser: whether it carries its own sign-ins (the
 *  default) or the user's shared ones, and, on the shared ones, the sites the
 *  user took away from this agent (registrable domains). */
export interface BoundAgentBrowser {
  own: boolean;
  blockedSites: readonly string[];
}

const OWN_BROWSER: BoundAgentBrowser = { own: true, blockedSites: [] };

/** What a personal agent's session may do without asking: the risk classes the
 *  user set free (autonomy/profiles.ts personalAgentProfile), and the two
 *  switches that are not risk classes. Nothing here covers acting after a
 *  planted-looking instruction: that cannot be freed. */
export interface BoundAgentFreedoms {
  risks: readonly ToolRisk[];
  firstContact: boolean;
  privateToPublic: boolean;
  /** The user put the agent in command (agents/types.ts inCommand). */
  inCommand?: boolean;
}

const NOTHING_FREED: BoundAgentFreedoms = { risks: [], firstContact: false, privateToPublic: false };

/** The personal agent a session belongs to, as the inbox names it. */
export interface BoundAgentLabel {
  agentId: string;
  name: string;
  icon?: string;
  job?: string;
}

/** The answers that limit a session or say whose it is. Every other one, a new
 *  one included, frees it from asking and is reached through freeingSource alone. */
type LimitingAnswer = "toolRefusal" | "secretRefusal" | "connectors" | "jobConnectors" | "mailboxes" | "browser" | "identity" | "label";

let registered: BoundAgentSource | null = null;
/** The registered source, as far as every session may read it. */
let source: Pick<BoundAgentSource, LimitingAnswer> | null = null;

/** The agents module registers itself when it loads (agents/personal.ts). */
export function setBoundAgentSource(next: BoundAgentSource | null): void {
  registered = next;
  source = next;
}

/** Whatever lets this session do something without asking: the one way to it.
 *  Null for a chat that went on from one of an agent's: the user freed the agent
 *  in its own chat and runs, and a copy of the conversation is neither. */
function freeingSource(binding: AgentBinding): BoundAgentSource | null {
  return binding.continues ? null : registered;
}

/** The personal agent this session belongs to, its standing chat or one of its
 *  background runs; undefined for every other session. */
export function boundAgentOf(sessionId: string | undefined): string | undefined {
  return sessionId ? agentBindings().get(sessionId)?.agentId : undefined;
}

/** Did this chat go on from one of a personal agent's? Then it asks for whatever
 *  either the agent or an ordinary chat would ask for (approval-decision.ts). */
export function continuesAgentChat(sessionId: string | undefined): boolean {
  return !!sessionId && !!agentBindings().get(sessionId)?.continues;
}

/** Is this session one of a personal agent's background runs (not its chat)? */
export function isBoundAgentRun(sessionId: string | undefined): boolean {
  return !!sessionId && !!agentBindings().get(sessionId)?.run;
}

/** The job a personal agent's background run is for, when it is for one. */
export function boundAgentJobOf(sessionId: string | undefined): string | undefined {
  return sessionId ? agentBindings().get(sessionId)?.run?.jobId : undefined;
}

const NOT_THE_AGENTS =(toolName: string): string =>
  `"${toolName}" is not one of this agent's tools; the user chooses them in the agent's settings`;

/**
 * Why a personal agent's session may not hold this tool, or undefined: the
 * session is no personal agent's, or its agent holds the tool. With the call's
 * arguments, also why this call may not be made (where a connector's request
 * may go). One answer for the schema (tool-registry.ts hiddenForSession) and
 * for dispatch (session/policy.ts).
 */
export function boundAgentToolRefusal(toolName: string, sessionId: string | undefined, args?: Record<string, unknown>): string | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  if (!binding) return undefined;
  return source ? source.toolRefusal(binding.agentId, toolName, args, scopeOf(binding)) : NOT_THE_AGENTS(toolName);
}

/** Why a personal agent's session may not use this stored secret, or
 *  undefined: the session is no personal agent's, or a connector switched on
 *  for its agent uses the secret. Asked wherever a vault secret is about to
 *  leave for a call. */
export function boundAgentSecretRefusal(secretName: string, sessionId: string | undefined): string | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  if (!binding) return undefined;
  return source ? source.secretRefusal(binding.agentId, secretName, scopeOf(binding)) : `the stored secret "${secretName}" is not this agent's to use`;
}

/** The connectors switched on for a personal agent's session; undefined for
 *  every other session (which is told about everything connected). */
export function boundAgentConnectors(sessionId: string | undefined): ReadonlySet<string> | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  return binding ? new Set(source?.connectors(binding.agentId, scopeOf(binding)) ?? []) : undefined;
}

/** The mailboxes a personal agent's session may use this mail tool on;
 *  undefined for every other session (which may use every mailbox). */
export function boundAgentMailboxes(sessionId: string | undefined, toolName: string): readonly string[] | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  return binding ? source?.mailboxes?.(binding.agentId, toolName, scopeOf(binding)) ?? [] : undefined;
}

/** The identity section of a bound chat's prompt; empty for every other session. */
export function boundAgentIdentity(sessionId: string | undefined): string {
  const agentId = boundAgentOf(sessionId);
  return agentId === undefined ? "" : source?.identity(agentId) ?? "";
}

/** Which personal agent this session belongs to, by name, for the inbox;
 *  undefined for every other session, and for an agent that is gone. */
export function boundAgentLabel(sessionId: string | undefined): BoundAgentLabel | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  const label = binding ? source?.label(binding.agentId, binding.run?.jobId) : undefined;
  return binding && label ? { agentId: binding.agentId, ...label } : undefined;
}

/** The browser of the personal agent this session belongs to; undefined for
 *  every other session, which browses as it always has. With no source, or an
 *  agent that is gone, it is the agent's own profile: the user's sign-ins are
 *  reached only when the user gave them to an agent that exists. */
export function boundAgentBrowser(sessionId: string | undefined): ({ agentId: string } & BoundAgentBrowser) | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  if (!binding) return undefined;
  return { agentId: binding.agentId, ...(source?.browser?.(binding.agentId) ?? OWN_BROWSER) };
}

/** What a personal agent's session may do without asking; undefined for every
 *  other session. An agent that is gone, or no source, is free to do nothing. */
export function boundAgentFreedoms(sessionId: string | undefined): BoundAgentFreedoms | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  if (!binding) return undefined;
  return freeingSource(binding)?.freedoms(binding.agentId, binding.run?.jobId) ?? NOTHING_FREED;
}

/** A personal agent's session whose agent keeps its own notes without asking
 *  (agents/types.ts notesAskFirst). False for every other session. */
export function boundAgentNotesFree(sessionId: string | undefined): boolean {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  return !!binding && freeingSource(binding)?.notesFree?.(binding.agentId) === true;
}

/** A personal agent's session that read only sites its user trusts it to
 *  learn from (agents/personal-trusted-sites.ts). False for every other
 *  session, and for one that read nothing or anything else. */
export function boundAgentReadOnlyTrusted(sessionId: string | undefined, sources: readonly string[]): boolean {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  return !!binding && freeingSource(binding)?.readOnlyTrusted?.(binding.agentId, sources) === true;
}

/** What a save card in a personal agent's chat may offer: to trust the sites
 *  the chat read, for this agent, and how to do it once the user ticks it.
 *  Undefined for every other session, and when anything read was not a site. */
export function boundAgentTrustOffer(sessionId: string | undefined, sources: readonly string[]): { label: string; take: () => void } | undefined {
  const binding = sessionId ? agentBindings().get(sessionId) : null;
  const freeing = binding && freeingSource(binding);
  if (!binding || !freeing?.trustSites) return undefined;
  const sites = freeing.trustableSites?.(binding.agentId, sources);
  const name = freeing.label(binding.agentId)?.name;
  if (!sites || sites.length === 0 || !name) return undefined;
  const agentId = binding.agentId;
  const trust = freeing.trustSites.bind(freeing);
  return { label: `Always trust ${sites.join(", ")} for ${name}'s saves`, take: () => trust(agentId, sites) };
}
