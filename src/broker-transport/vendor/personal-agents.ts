// Personal agents as the phone sees them, over the device http tunnel.
//
// A personal agent is one of the user's standing teammates on the desktop ("Steve",
// who handles email and travel): a name, a standing chat, jobs that run when asked,
// on a schedule or when something happens, the connectors and capabilities it holds,
// and what it may do without asking (its freedoms). The phone lists them, opens one,
// runs or pauses a job, answers and edits its drafts, and changes its settings (owner
// call, 2026-11-30). What it does without asking, and the sites it is trusted on, are
// changed from the phone both ways, as on the desktop: the phone is the owner's own hand
// (owner call, 2026-12-27). Creating and deleting an agent stay on the desktop: its
// tunnel refuses POST to PERSONAL_AGENTS_PATH and DELETE on an agent, whatever a client
// sends.
//
// An agent's drafts waiting for approval are ordinary inbox items whose `from` names
// the agent (inbox.ts): the phone answers them with its inbox frames and reads or
// edits one through INBOX_DRAFT_PATH and INBOX_EDIT_PATH.

import { asNumber, asRecord, asString, type Rec } from "./guards.js";
import { parseInboxItem, type InboxItem } from "./inbox.js";

/** The agents (GET → { agents }). */
export const PERSONAL_AGENTS_PATH = "/api/personal-agents";
/** What is connected to the desktop: the connector switches an agent's settings show (GET → { connectors }). */
export const PERSONAL_AGENT_CONNECTORS_PATH = "/api/personal-agents/connectors";
/** What an agent can be given, by capability (GET → { capabilities }). */
export const PERSONAL_AGENT_CAPABILITIES_PATH = "/api/personal-agents/capabilities";
/** A personal agent's open draft (GET ?id=<inbox item id> → PersonalAgentDraft). */
export const INBOX_DRAFT_PATH = "/api/inbox/draft";
/** Change a draft before answering it (POST { id, args } → PersonalAgentDraft). */
export const INBOX_EDIT_PATH = "/api/inbox/edit";

const seg = (s: string): string => encodeURIComponent(s);
/** One agent: GET → { agent }, PATCH a PersonalAgentPatch → { agent }. A PATCH whose
 *  `baseVersion` is not the agent's version now changes nothing: 409 { error, agent }, with
 *  the agent as it is. A 409 without `agent` is a refusal of the change itself (a name taken). */
export const personalAgentPath = (id: string): string => `${PERSONAL_AGENTS_PATH}/${seg(id)}`;
/** What it did, newest first (GET → { activity }). */
export const personalAgentActivityPath = (id: string): string => `${personalAgentPath(id)}/activity`;
/** What the user answered to its drafts, per kind of action (GET → { approvals }). */
export const personalAgentApprovalsPath = (id: string): string => `${personalAgentPath(id)}/approvals`;
/** What each of its triggers has seen (GET → { triggers, hookBase }). */
export const personalAgentTriggersPath = (id: string): string => `${personalAgentPath(id)}/triggers`;
/** Run one job now (POST, no body → { ok, runId }). */
export const personalAgentJobRunPath = (id: string, jobId: string): string => `${personalAgentPath(id)}/jobs/${seg(jobId)}/run`;
/** Its notes: GET → { notes, max }, PUT { notes } → { notes }; "" removes them. The desktop checks
 *  a write like any memory write and refuses text that reads as a planted instruction. */
export const personalAgentNotesPath = (id: string): string => `${personalAgentPath(id)}/notes`;
/** Its inbox, the notes left for it (by the user's other agents, their main agent, the user) and
 *  the ones it left: GET → { received, sent, unread }; POST { text, urgent? } leaves one from the
 *  user → { note, started } (urgent starts the agent now). It reads unread notes at its next run
 *  or chat; one unread for 14 days expires. */
export const personalAgentInboxPath = (id: string): string => `${personalAgentPath(id)}/inbox`;
/** One note in its inbox: DELETE removes it. */
export const personalAgentInboxNotePath = (id: string, noteId: string): string => `${personalAgentInboxPath(id)}/${seg(noteId)}`;
/** Its picture: GET → the image (PNG, JPEG or WebP; add `?v=<avatar>` so a new picture is a new
 *  address), PUT { image } → { avatar } with a data URL or base64 of one (5 MB at most), DELETE
 *  removes it. Absent until the user gives it one; draw its icon meanwhile. */
export const personalAgentAvatarPath = (id: string): string => `${personalAgentPath(id)}/avatar`;
/** Its browser: GET → PersonalAgentBrowser. */
export const personalAgentBrowserPath = (id: string): string => `${personalAgentPath(id)}/browser`;
/** Sign its own browser out of one site (POST { site }) or of everything (POST, no body).
 *  Refused (409) while it uses the user's sign-ins: those are the user's. */
export const personalAgentSignOutPath = (id: string): string => `${personalAgentBrowserPath(id)}/sign-out`;
export const personalAgentSignOutAllPath = (id: string): string => `${personalAgentBrowserPath(id)}/sign-out-all`;

/** The kinds of action an agent can be set free to take without asking.
 *  "shell" (running commands on the desktop) was added within this protocol
 *  version: an older peer drops it when parsing, as it drops any unknown. */
export const FREEABLE_ACTIONS = ["external-comms", "network-write", "workspace-write", "shell", "publish"] as const;
export type FreeableAction = (typeof FREEABLE_ACTIONS)[number];

/** What the user lets an agent do without asking. Empty: it drafts and waits. */
export interface AgentFreedoms {
  actions?: FreeableAction[];
  /** Deleting: its own switch, never part of `actions`. */
  delete?: boolean;
  /** A first message to someone it has not written to before. */
  firstContact?: boolean;
  /** Sending private content somewhere the user did not name. */
  privateToPublic?: boolean;
}

/** Something that starts a job when it happens. `everyMinutes`: how often a mailbox
 *  or a page is looked at. A kind this build does not know is dropped by the parser. */
export type JobTrigger =
  | { id: string; kind: "mail"; mailbox?: string; from?: string; subject?: string; everyMinutes?: number }
  | { id: string; kind: "page"; url: string; after?: string; before?: string; everyMinutes?: number }
  | { id: string; kind: "folder"; path: string }
  | { id: string; kind: "webhook" };

export interface PersonalAgentJob {
  id: string;
  name: string;
  /** What the job covers, in the user's words. */
  purpose: string;
  /** The connectors this job uses; absent: all of the agent's. */
  connectors?: string[];
  /** When it runs on its own; absent: only when asked or triggered. */
  schedule?: string;
  triggers?: JobTrigger[];
  /** Paused by the user: its schedule and triggers wait. */
  paused?: boolean;
  /** What a run of this job may also do without asking. */
  freed?: { actions?: FreeableAction[] };
}

/** A helper script the user registered on the desktop. The phone shows it; adding
 *  one names a file on that computer, so it is done there. */
export interface PersonalAgentHelper {
  name: string;
  description: string;
  path: string;
  sha256: string;
  secrets: string[];
  changes: boolean;
}

/** An agent as the list shows it. */
export interface PersonalAgentSummary {
  id: string;
  name: string;
  icon?: string;
  /** Its picture's version, when it has one (personalAgentAvatarPath). */
  avatar?: string;
  /** Its jobs in one line. */
  description: string;
  /** Its standing chat; null only if the link was lost. */
  chatId: string | null;
  /** A run of it is under way. */
  working: boolean;
}

/** An agent with everything its settings show. */
export interface PersonalAgent extends PersonalAgentSummary {
  instructions: string;
  jobs: PersonalAgentJob[];
  /** Connectors switched on for it (connected or not). */
  connectors: string[];
  /** For a connector the user narrowed, the tools it keeps. */
  connectorTools: Record<string, string[]>;
  freed: AgentFreedoms;
  /** Whose sign-ins its browser carries. */
  browser: "own" | "shared";
  /** Sites taken away from it on the shared sign-ins. */
  blockedSites: string[];
  /** Sites it may learn from without asking. */
  trustedSites: string[];
  /** Present when it asks before saving to its own notes something it learned from outside;
   *  absent, the default, it keeps them as it learns. */
  notesAskFirst?: true;
  /** Present when the user put it in command: in its chat and every run, each job's included,
   *  it does what its work needs without asking, whatever `freed` says. Paying still asks. */
  inCommand?: true;
  helpers: PersonalAgentHelper[];
  /** The tools it holds of its own. */
  tools: string[];
  /** Which state of the agent this is: opaque, different after every change to it. A desktop
   *  from before it sends none. */
  version?: string;
}

/** A change to an agent (PATCH). Every field is optional; a list replaces the
 *  agent's whole list. A job without an id is a new job; one left out is removed. */
export interface PersonalAgentPatch {
  name?: string;
  icon?: string;
  instructions?: string;
  jobs?: Array<Omit<PersonalAgentJob, "id"> & { id?: string }>;
  tools?: string[];
  connectors?: string[];
  connectorTools?: Record<string, string[]>;
  freed?: AgentFreedoms;
  browser?: "own" | "shared";
  blockedSites?: string[];
  trustedSites?: string[];
  /** Whether it asks before saving to its own notes something it learned from outside. */
  notesAskFirst?: boolean;
  /** Put it in command, or take it out. */
  inCommand?: boolean;
  /** The `version` of the read this change was built on: the desktop refuses the change when the
   *  agent has changed since. Absent, or on a desktop from before it, the change always applies. */
  baseVersion?: string;
}

/** A connector the desktop has: a switch in an agent's settings. */
export interface PersonalAgentConnector {
  id: string;
  kind: string;
  name: string;
  icon?: string;
  description?: string;
  tools: string[];
}

/** A capability an agent can be given: a set of tools behind one switch. `base`: every
 *  agent holds it. `sensitive`: the desktop warns before giving it. */
export interface PersonalAgentCapability {
  id: string;
  label: string;
  help: string;
  base: boolean;
  sensitive: boolean;
  tools: Array<{ name: string; does: string }>;
}

/** One entry of what an agent did: a background run or a turn of its chat. */
export interface PersonalAgentActivity {
  id: string;
  kind: "run" | "chat";
  title: string;
  at: number;
  status: string;
  /** Tool calls it made, and how many of them were refused or wait for the user. */
  actions: number;
  held: number;
}

/** What the user answered to an agent's drafts for one kind of action. */
export interface PersonalAgentApprovalRow {
  jobId?: string;
  action: string;
  approved: number;
  edited: number;
  declined: number;
  /** Approved as written, in a row, up to now. */
  streak: number;
}

/** What a trigger has seen, by trigger id; `note` says why it is not looking. */
export interface PersonalAgentTriggerStatus {
  lastLookAt?: number;
  lastFiredAt?: number;
  note?: string;
}

/** An agent's browser as its settings show it. `listed`: false when the desktop could not
 *  ask what the profile is signed in to. `sites`: what its browser carries a sign-in for (its
 *  own profile's, or the user's when shared). `otherDoors`: a service whose connector is off
 *  for it that its browser still reaches, signed in. */
export interface PersonalAgentBrowser {
  mode: "own" | "shared";
  listed: boolean;
  sites: Array<{ site: string; hosts: string[] }>;
  blockedSites: string[];
  otherDoors: Array<{ connectorId: string; name: string; site: string }>;
}

/** A draft an agent wants approved: the inbox item, the tool and the arguments it
 *  would run with. `edited`: the user changed it already. */
export interface PersonalAgentDraft {
  item: InboxItem;
  toolName: string;
  args: Record<string, unknown>;
  edited: boolean;
}

/** The desktop's agents changed (made, changed, removed, or a run started or ended
 *  where that shows). A client that shows them reads PERSONAL_AGENTS_PATH again. */
export type PersonalAgentsChangedFrame = { type: "settings_changed"; settings: { personalAgents: true } & Rec };

export function isPersonalAgentsChangedFrame(raw: unknown): raw is PersonalAgentsChangedFrame {
  const r = asRecord(raw);
  return r !== null && r.type === "settings_changed" && asRecord(r.settings)?.personalAgents === true;
}

// --- parsers: the desktop's answers arrive as untrusted JSON ---

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
}

function stringLists(v: unknown): Record<string, string[]> {
  const rec = asRecord(v);
  const out: Record<string, string[]> = {};
  if (rec) for (const [k, list] of Object.entries(rec)) if (Array.isArray(list)) out[k] = strings(list);
  return out;
}

function actions(v: unknown): FreeableAction[] {
  return strings(v).filter((a): a is FreeableAction => (FREEABLE_ACTIONS as readonly string[]).includes(a));
}

export function parseFreedoms(raw: unknown): AgentFreedoms {
  const r = asRecord(raw);
  if (!r) return {};
  const out: AgentFreedoms = {};
  const acts = actions(r.actions);
  if (acts.length > 0) out.actions = acts;
  for (const key of ["delete", "firstContact", "privateToPublic"] as const) if (r[key] === true) out[key] = true;
  return out;
}

function minutes(r: Rec): { everyMinutes?: number } {
  const n = asNumber(r.everyMinutes);
  return n !== null && n > 0 ? { everyMinutes: n } : {};
}

function optional(r: Rec, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) { const v = asString(r[k]); if (v) out[k] = v; }
  return out;
}

export function parseJobTrigger(raw: unknown): JobTrigger | null {
  const r = asRecord(raw);
  const id = r ? asString(r.id) : null;
  if (!r || !id) return null;
  if (r.kind === "mail") return { id, kind: "mail", ...optional(r, ["mailbox", "from", "subject"]), ...minutes(r) };
  if (r.kind === "page") {
    const url = asString(r.url);
    return url ? { id, kind: "page", url, ...optional(r, ["after", "before"]), ...minutes(r) } : null;
  }
  if (r.kind === "folder") { const path = asString(r.path); return path ? { id, kind: "folder", path } : null; }
  if (r.kind === "webhook") return { id, kind: "webhook" };
  return null;
}

export function parsePersonalAgentJob(raw: unknown): PersonalAgentJob | null {
  const r = asRecord(raw);
  const id = r ? asString(r.id) : null;
  const name = r ? asString(r.name) : null;
  if (!r || !id || !name) return null;
  const job: PersonalAgentJob = { id, name, purpose: asString(r.purpose) ?? "" };
  if (Array.isArray(r.connectors)) job.connectors = strings(r.connectors);
  const schedule = asString(r.schedule);
  if (schedule) job.schedule = schedule;
  if (Array.isArray(r.triggers)) job.triggers = r.triggers.map(parseJobTrigger).filter((t): t is JobTrigger => t !== null);
  if (r.paused === true) job.paused = true;
  const freed = asRecord(r.freed);
  if (freed) job.freed = { actions: actions(freed.actions) };
  return job;
}

function parseHelper(raw: unknown): PersonalAgentHelper | null {
  const r = asRecord(raw);
  const name = r ? asString(r.name) : null;
  if (!r || !name) return null;
  return { name, description: asString(r.description) ?? "", path: asString(r.path) ?? "", sha256: asString(r.sha256) ?? "", secrets: strings(r.secrets), changes: r.changes === true };
}

/** An agent row; null without an id or a name. */
export function parsePersonalAgent(raw: unknown): PersonalAgent | null {
  const r = asRecord(raw);
  const id = r ? asString(r.id) : null;
  const name = r ? asString(r.name) : null;
  if (!r || !id || !name) return null;
  const icon = asString(r.icon);
  const avatar = asString(r.avatar);
  const version = asString(r.version);
  return {
    id,
    name,
    ...(icon ? { icon } : {}),
    ...(avatar ? { avatar } : {}),
    description: asString(r.description) ?? "",
    chatId: asString(r.chatId),
    working: r.working === true,
    instructions: asString(r.instructions) ?? "",
    jobs: Array.isArray(r.jobs) ? r.jobs.map(parsePersonalAgentJob).filter((j): j is PersonalAgentJob => j !== null) : [],
    connectors: strings(r.connectors),
    connectorTools: stringLists(r.connectorTools),
    freed: parseFreedoms(r.freed),
    browser: r.browser === "shared" ? "shared" : "own",
    blockedSites: strings(r.blockedSites),
    trustedSites: strings(r.trustedSites),
    ...(r.notesAskFirst === true ? { notesAskFirst: true as const } : {}),
    ...(r.inCommand === true ? { inCommand: true as const } : {}),
    helpers: Array.isArray(r.helpers) ? r.helpers.map(parseHelper).filter((h): h is PersonalAgentHelper => h !== null) : [],
    tools: strings(r.tools),
    ...(version ? { version } : {}),
  };
}

/** The list body ({ agents }); rows without an id or a name are dropped. */
export function parsePersonalAgents(raw: unknown): PersonalAgent[] {
  const list = asRecord(raw)?.agents;
  return Array.isArray(list) ? list.map(parsePersonalAgent).filter((a): a is PersonalAgent => a !== null) : [];
}

export function parsePersonalAgentConnectors(raw: unknown): PersonalAgentConnector[] {
  const list = asRecord(raw)?.connectors;
  if (!Array.isArray(list)) return [];
  const out: PersonalAgentConnector[] = [];
  for (const row of list) {
    const r = asRecord(row);
    const id = r ? asString(r.id) : null;
    if (!r || !id) continue;
    out.push({ id, kind: asString(r.kind) ?? "", name: asString(r.name) ?? id, ...optional(r, ["icon", "description"]), tools: strings(r.tools) });
  }
  return out;
}

export function parsePersonalAgentCapabilities(raw: unknown): PersonalAgentCapability[] {
  const list = asRecord(raw)?.capabilities;
  if (!Array.isArray(list)) return [];
  const out: PersonalAgentCapability[] = [];
  for (const row of list) {
    const r = asRecord(row);
    const id = r ? asString(r.id) : null;
    if (!r || !id) continue;
    const tools = Array.isArray(r.tools)
      ? r.tools.flatMap((t) => { const tr = asRecord(t); const name = tr ? asString(tr.name) : null; return name ? [{ name, does: asString(tr!.does) ?? "" }] : []; })
      : [];
    out.push({ id, label: asString(r.label) ?? id, help: asString(r.help) ?? "", base: r.base === true, sensitive: r.sensitive === true, tools });
  }
  return out;
}

export function parsePersonalAgentActivity(raw: unknown): PersonalAgentActivity[] {
  const list = asRecord(raw)?.activity;
  if (!Array.isArray(list)) return [];
  const out: PersonalAgentActivity[] = [];
  for (const row of list) {
    const r = asRecord(row);
    const id = r ? asString(r.id) : null;
    if (!r || !id || (r.kind !== "run" && r.kind !== "chat")) continue;
    out.push({ id, kind: r.kind, title: asString(r.title) ?? "", at: asNumber(r.at) ?? 0, status: asString(r.status) ?? "", actions: asNumber(r.actions) ?? 0, held: asNumber(r.held) ?? 0 });
  }
  return out;
}

export function parsePersonalAgentApprovals(raw: unknown): PersonalAgentApprovalRow[] {
  const list = asRecord(raw)?.approvals;
  if (!Array.isArray(list)) return [];
  const out: PersonalAgentApprovalRow[] = [];
  for (const row of list) {
    const r = asRecord(row);
    const action = r ? asString(r.action) : null;
    if (!r || !action) continue;
    const jobId = asString(r.jobId);
    out.push({ ...(jobId ? { jobId } : {}), action, approved: asNumber(r.approved) ?? 0, edited: asNumber(r.edited) ?? 0, declined: asNumber(r.declined) ?? 0, streak: asNumber(r.streak) ?? 0 });
  }
  return out;
}

/** The triggers body: status by trigger id, and the public base of a webhook's
 *  address (null while the desktop has no broker to take one). */
export function parsePersonalAgentTriggers(raw: unknown): { triggers: Record<string, PersonalAgentTriggerStatus>; hookBase: string | null } {
  const r = asRecord(raw);
  const triggers: Record<string, PersonalAgentTriggerStatus> = {};
  const rec = r ? asRecord(r.triggers) : null;
  if (rec) {
    for (const [id, v] of Object.entries(rec)) {
      const s = asRecord(v);
      if (!s) continue;
      const lastLookAt = asNumber(s.lastLookAt);
      const lastFiredAt = asNumber(s.lastFiredAt);
      const note = asString(s.note);
      triggers[id] = { ...(lastLookAt ? { lastLookAt } : {}), ...(lastFiredAt ? { lastFiredAt } : {}), ...(note ? { note } : {}) };
    }
  }
  return { triggers, hookBase: r ? asString(r.hookBase) : null };
}

/** A draft body; null when it is not one (the desktop answers 404 for an item that
 *  is not an open draft). */
export function parsePersonalAgentDraft(raw: unknown): PersonalAgentDraft | null {
  const r = asRecord(raw);
  const item = r ? parseInboxItem(r.item) : null;
  const toolName = r ? asString(r.toolName) : null;
  const args = r ? asRecord(r.args) : null;
  if (!r || !item || !toolName || !args) return null;
  return { item, toolName, args, edited: r.edited === true };
}

/** The notes body; null when it is not one. */
export function parsePersonalAgentNotes(raw: unknown): { notes: string; max: number | null } | null {
  const r = asRecord(raw);
  const notes = r ? asString(r.notes) : null;
  if (!r || notes === null) return null;
  return { notes, max: asNumber(r.max) };
}

/** The browser body; null when it is not one. */
export function parsePersonalAgentBrowser(raw: unknown): PersonalAgentBrowser | null {
  const r = asRecord(raw);
  if (!r || (r.mode !== "own" && r.mode !== "shared")) return null;
  const sites = Array.isArray(r.sites)
    ? r.sites.flatMap((s) => { const sr = asRecord(s); const site = sr ? asString(sr.site) : null; return sr && site ? [{ site, hosts: strings(sr.hosts) }] : []; })
    : [];
  const otherDoors = Array.isArray(r.otherDoors)
    ? r.otherDoors.flatMap((d) => {
      const dr = asRecord(d);
      const connectorId = dr ? asString(dr.connectorId) : null;
      const site = dr ? asString(dr.site) : null;
      return dr && connectorId && site ? [{ connectorId, name: asString(dr.name) ?? connectorId, site }] : [];
    })
    : [];
  return { mode: r.mode, listed: r.listed === true, sites, blockedSites: strings(r.blockedSites), otherDoors };
}

/** Who left a note: another of the user's agents, the user's main agent, or the user. */
export type AgentNoteFrom = { kind: "agent"; agentId: string; name: string } | { kind: "main"; name: string } | { kind: "user"; name: string };

/** A note in an agent's inbox. `readAt` is set once the agent read it, or it expired unread. */
export type AgentNote = {
  id: string;
  to: string;
  from: AgentNoteFrom;
  text: string;
  urgent: boolean;
  createdAt: number;
  readAt?: number;
  expired?: true;
};

function parseAgentNote(raw: unknown): AgentNote | null {
  const r = asRecord(raw);
  const f = r ? asRecord(r.from) : null;
  const id = r ? asString(r.id) : null;
  const to = r ? asString(r.to) : null;
  const text = r ? asString(r.text) : null;
  const name = f ? asString(f.name) : null;
  if (!r || !f || !id || !to || text === null || !name) return null;
  const agentId = asString(f.agentId);
  const from: AgentNoteFrom | null = f.kind === "agent" && agentId ? { kind: "agent", agentId, name } : f.kind === "main" ? { kind: "main", name } : f.kind === "user" ? { kind: "user", name } : null;
  if (!from) return null;
  const readAt = asNumber(r.readAt);
  return {
    id, to, from, text,
    urgent: r.urgent === true,
    createdAt: asNumber(r.createdAt) ?? 0,
    ...(readAt !== null ? { readAt } : {}),
    ...(r.expired === true ? { expired: true as const } : {}),
  };
}

/** The inbox body; null when it is not one. A note that does not read as one is left out. */
export function parseAgentInbox(raw: unknown): { received: AgentNote[]; sent: AgentNote[]; unread: number } | null {
  const r = asRecord(raw);
  if (!r || !Array.isArray(r.received) || !Array.isArray(r.sent)) return null;
  const notes = (list: unknown[]) => list.map(parseAgentNote).filter((n): n is AgentNote => n !== null);
  return { received: notes(r.received), sent: notes(r.sent), unread: asNumber(r.unread) ?? 0 };
}
