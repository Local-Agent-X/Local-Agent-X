/**
 * Canonical agent types — what the catalog (src/agents/catalog.ts) reads
 * out of the template store (src/agent-store/template-store.ts).
 *
 * Three concepts, deliberately separated where today's code mashes them
 * together:
 *
 *   AgentDefinition  — what an agent IS. Role, prompt, allowed tools,
 *                      icon, description. Reusable. No lifecycle.
 *                      No org metadata. No persistence state.
 *
 *   OrganizationMember — what an agent IS WITHIN AN ORG. Hired flag,
 *                      reportsTo, heartbeat, budget, project membership.
 *                      Today this is mashed into AgentTemplate; the
 *                      canonical layer splits it so future migrations
 *                      can isolate the two.
 *
 *   RunRef           — a single execution. Returned by invokeAgent().
 *                      Already lives in src/agent-store.ts as AgentRun;
 *                      we re-export the shape here so downstream code
 *                      depends on the canonical name, not the file.
 *
 * This module is types-only. The catalog (catalog.ts) is the runtime
 * source of truth; invoke.ts is the single entrypoint to spawn.
 */

import type { ProviderId } from "../providers/provider-ids.js";
import type { ReasoningEffort } from "../providers/reasoning-effort.js";
import type { TaskDelegation } from "../ops/types.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

/** A pinned (provider, model) pair. Used by AgentDefinition.defaultModel
 *  (template-level pin), ProjectRoster.model (per-project override), and
 *  InvokeOpts.modelOverride (per-run override) — three rungs of the
 *  resolution chain consumed by resolveAgentModel() in agents/invoke.ts. */
export interface AgentModelPin {
  provider: ProviderId;
  model: string;
}

/** The canonical "what is an agent" record — pure definition, no state. */
export interface AgentDefinition {
  /** Stable identifier. For built-ins this is "builtin-<role>"; for user
   *  agents it's "tpl-<timestamp>-<rand>" (matches AgentTemplate ID shape
   *  so legacy callers can pass either through). */
  id: string;
  /** Display name (e.g. "Researcher"). */
  name: string;
  /** Short role slug used by orchestrators and the agency planner
   *  (e.g. "researcher", "coder", "ceo"). Multiple definitions MAY share
   *  a role; the catalog dedupes by id, not role. */
  role: string;
  /** Load-bearing prompt the agent runs under. */
  systemPrompt: string;
  /** Tools the agent may call. Names match the registered ToolDefinition
   *  set; unknown tools at spawn time are dropped with a warn. */
  allowedTools: string[];
  /** One-line UI description. Appears in pickers and slash popups. */
  description: string;
  /** Optional emoji/icon for UI rendering. */
  icon?: string;
  /** Optional persona body — extra context appended after systemPrompt,
   *  separated from the role-level prompt so org-specific personas can
   *  layer on without forking the base role. */
  persona?: string;
  /** True = spawn this agent inside an isolated git worktree of the LAX
   *  repo (for source-code edits). Default false. Replaces the legacy
   *  role-string regex (`isCodeRole`) in handler-events.ts. Set true
   *  ONLY when the agent edits LAX itself; leave false for everything
   *  that edits user projects (chunk-runner workers, etc) or operates
   *  in the web/file/shell surface (operator, researcher, browser). */
  requiresWorktree?: boolean;
  /** Template-level default provider+model pin. Rung 3 of the
   *  resolveAgentModel chain (run-override → roster.model → this →
   *  undefined). Leave unset to let the global default win. */
  defaultModel?: AgentModelPin;
}

/** One thing a personal agent is for ("Email", "Travel"). A job is added or
 *  removed without rewriting the agent. */
export interface PersonalAgentJob {
  id: string;
  name: string;
  /** What the job covers, in the user's words. */
  purpose: string;
  /** The connectors this job uses, out of the agent's switched-on ones. A
   *  background run for the job holds these only. Absent: all of the agent's. */
  connectors?: string[];
  /** When the job runs on its own (a mission schedule, cron/). Absent: only
   *  when asked. Set only by the user. */
  schedule?: string;
  /** What else starts the job on its own: new mail, a page that changed, a
   *  file in a folder, a webhook (agents/job-triggers.ts). Absent: only its
   *  schedule, or when asked. Set only by the user. */
  triggers?: JobTrigger[];
  /** A scheduled job the user paused. A paused job's triggers wait too. */
  paused?: boolean;
  /** What a background run of this job may also do without asking, on top of
   *  what the agent is free to do everywhere. Set only by the user. */
  freed?: Pick<AgentFreedoms, "actions">;
}

/** Something that starts a job when it happens (agents/job-triggers.ts).
 *  `id` keys what the trigger has seen so far; for a webhook it is also the
 *  unguessable part of its address. `everyMinutes` is how often a mailbox or a
 *  page is looked at (2.5 at the least, 5 when unset). */
export type JobTrigger =
  | { id: string; kind: "mail"; mailbox?: string; from?: string; subject?: string; everyMinutes?: number }
  | { id: string; kind: "page"; url: string; after?: string; before?: string; everyMinutes?: number }
  | { id: string; kind: "folder"; path: string }
  | { id: string; kind: "webhook" };

/** The kinds of action a personal agent can be set free to take without
 *  asking, each a risk class of the approval rules (autonomy/profiles.ts):
 *  sending a message, changing something in a connected service, writing
 *  files, running commands, publishing. Deleting is not here: it is a switch
 *  of its own (AgentFreedoms).
 *
 *  Running commands is freeable unconfined (owner decision 2026-12-19): a
 *  scheduled agent told to run its own simulations stopped at every command
 *  with nobody there to answer. Freed, its shell is the user's own terminal:
 *  it can reach any file or site this computer can. What still asks: an agent
 *  that read a planted-looking instruction (injection-exposure.ts), and the
 *  switches of their own below. */
export const FREEABLE_ACTIONS = ["external-comms", "network-write", "workspace-write", "shell", "publish"] as const;
export type FreeableAction = (typeof FREEABLE_ACTIONS)[number];

/** What the user has let an agent do without asking. Absent, or empty: it
 *  drafts and waits for everything, which is how every agent starts. Set only
 *  by the user. One rule has no entry here and cannot be freed: an agent that
 *  has read a planted-looking instruction acts on nothing by itself
 *  (tool-execution/injection-exposure.ts). */
export interface AgentFreedoms {
  /** Kinds of action it takes without asking. */
  actions?: FreeableAction[];
  /** Deleting. Its own switch: never part of `actions`, never suggested by
   *  the app. (Paying gets its own switch, with limits, when LAX has a tool
   *  that pays: none does today, so there is nothing to free.) */
  delete?: boolean;
  /** A first message to someone it has not written to before. Its own switch. */
  firstContact?: boolean;
  /** Sending private content somewhere the user did not name. Its own switch. */
  privateToPublic?: boolean;
}

/** A helper script the user registered for one personal agent
 *  (agents/personal-helpers.ts): a program on this computer, run with the
 *  vault keys it names, only while its contents are the ones approved. */
export interface PersonalAgentHelper {
  /** What the agent passes to run it. */
  name: string;
  /** What it does, as the agent is told. */
  description: string;
  /** The script's full path. */
  path: string;
  /** SHA-256 of the contents the user approved by saving it. */
  sha256: string;
  /** Vault names handed to it as environment variables. */
  secrets: string[];
  /** True: it changes something (helper_run, asks unless set free). False: it
   *  only reads (helper_read). */
  changes: boolean;
}

/** What makes an agent definition a personal agent (agents/personal.ts): a
 *  standing teammate of the user's, with its own chat in the sidebar and no
 *  project. Its chat is recorded in session/agent-binding.ts, not here. */
export interface PersonalAgentBlock {
  jobs: PersonalAgentJob[];
  /** The connectors switched on for this agent (integrations/connectors.ts
   *  ids). Absent or empty: none, which is how every agent starts. Set only by
   *  the user (routes/agents/personal.ts). */
  connectors?: string[];
  /** For a switched-on connector, the only tools of it this agent holds (the
   *  Email connector: read and mark, but not send). Absent for a connector:
   *  all of its tools. Set only by the user (agents/personal-connectors.ts). */
  connectorTools?: Record<string, string[]>;
  /** Its helper scripts (agents/personal-helpers.ts). Set only by the user. */
  helpers?: PersonalAgentHelper[];
  /** What the agent may do without asking, in its chat and in every run. */
  freed?: AgentFreedoms;
  /** Whose sign-ins its browser carries: its own (absent, the default) or the
   *  user's shared ones (agents/personal-browser.ts). Set only by the user. */
  browser?: "own" | "shared";
  /** On the shared sign-ins: the sites the user took away from this agent
   *  (registrable domains). Kept while it is on its own, where it applies to
   *  nothing. Set only by the user. */
  blockedSites?: string[];
  /** Sites the user trusts this agent to learn from (registrable domains):
   *  after its chat or run read only these, it saves to its notes or to memory
   *  without asking (agents/personal-trusted-sites.ts). Reading anything else
   *  asks as before. Set only by the user. */
  trustedSites?: string[];
  /** The user turned off its saving to its own notes without asking: each
   *  save after it read anything from outside asks first. Absent (the default,
   *  owner decision 2026-12-19): it keeps its own notes as it learns, and asks
   *  only after reading a planted-looking instruction. Set only by the user. */
  notesAskFirst?: true;
  /** The user put it in command (owner decision 2026-12-19): in its chat and
   *  every run it does what its work needs without asking, as Agent in Command
   *  does for the owner's own work (autonomy/agent-in-command.ts). Paying and
   *  a red publish review still ask, a stored secret's value or personal data
   *  going out is refused, and after its session reads a planted-looking
   *  instruction every change asks again. Set only by the user. */
  inCommand?: true;
  /** The voice it speaks in on a call (agents/personal-voice.ts): a Kokoro
   *  voice or one of the user's clones. Absent, the user's own voice. Set only
   *  by the user. */
  voice?: string;
  /** Where the user put it among their agents (agents/personal-order.ts);
   *  absent until they move one. Set only by the user. */
  order?: number;
  /** Its standing chat, named in the record so it travels with the agent to
   *  every computer the user syncs (agents/personal-chat-home.ts). Absent on an
   *  agent made before the record named it. */
  chatId?: string;
}

/** A change to a personal agent, as sent: any of what the user may change, not
 *  yet checked (agents/personal.ts checks each). `baseVersion` is the state it
 *  was built on. Which of these the phone may change: agents/phone-changes.ts. */
export interface PersonalAgentChange {
  name?: unknown;
  icon?: unknown;
  instructions?: unknown;
  jobs?: unknown;
  tools?: unknown;
  connectors?: unknown;
  connectorTools?: unknown;
  helpers?: unknown;
  freed?: unknown;
  browser?: unknown;
  blockedSites?: unknown;
  trustedSites?: unknown;
  notesAskFirst?: unknown;
  inCommand?: unknown;
  voice?: unknown;
  baseVersion?: unknown;
}

/** Org-level metadata about an agent definition. Lives separately from
 *  AgentDefinition so the "what" and "where in the org" are not coupled. */
export interface OrganizationMember {
  /** Foreign key to AgentDefinition.id. */
  agentId: string;
  /** Active employee vs. just a template the user might hire later. */
  hired: boolean;
  /** ID of the agent this one reports to (drives delegation routing
   *  once the org chart becomes load-bearing). */
  reportsTo?: string;
  /** Project membership — agents are scoped to a project when set. */
  projectId?: string;
  /** Cron-style wake-up schedule. */
  heartbeatSchedule?: string;
  heartbeatEnabled?: boolean;
  /** Monthly spend cap (USD) + ledger. */
  budget?: { maxPerMonth: number; spent: number; resetAt: number };
}

/** Project-scoping for catalog lookups and invocations. When set, the
 *  catalog filters to agents on the project's roster (Project.agentIds)
 *  and the invoke layer intersects the agent's allowedTools with the
 *  project's allowedTools. Absent → full catalog, full tool surface. */
export interface InvokeScope {
  projectId: string;
}

/** Options passed to invokeAgent. */
export interface InvokeOpts {
  /** Parent session — captured at spawn so streams/UI can attribute the
   *  run to the chat that started it. Optional for headless invokes. */
  parentSessionId?: string;
  /** Parent agent — set when an agent spawns a child agent (delegation
   *  chain). Used for the run tree in AgentRunStore. */
  parentAgentId?: string;
  /** Override the run's session id (default: `agent-<agentId>`). The
   *  operations executor sets one stable id for all of an op's sequential
   *  phases so session-scoped state — notably the browser tab + element
   *  refs — carries across phases. Does not change the run identity. */
  sessionId?: string;
  /** Override the definition's allowedTools — narrower than the
   *  definition allows is fine; broader is silently capped. */
  toolOverride?: string[];
  /** Display name override — when the caller wants to name this
   *  particular run (e.g. "Q3 research"). */
  nameOverride?: string;
  /** Org-scope. Main agent (default chat) omits this and sees the full
   *  catalog. Agents running inside a project pass scope so delegation
   *  is gated by the org's roster + tool allowlist. */
  scope?: InvokeScope;
  /** Per-run provider+model pin. Rung 1 of resolveAgentModel —
   *  highest-priority override, used by delegation tools that want to
   *  pick a model explicitly for a single invocation. */
  modelOverride?: AgentModelPin;
  /** Run on the user's default model, whatever the definition or the chat it
   *  reports to is pinned to. Under modelOverride. */
  onDefaultModel?: true;
  /** Per-run think level, above the chat's own (resolveAgentEffort): a plan
   *  putting one task at another level than the chat. */
  effortOverride?: ReasoningEffort;
  /** Absolute dir this run is sanctioned to mutate (e.g. the auto-build
   *  loop's project dir). The driver registers it with the security layer
   *  for the run's session — the same standing a worktree grants — and
   *  removes it when the run ends. Ignored when the definition provisions
   *  a real worktree. */
  workRoot?: string;
  /** A folder inside workRoot that the run's file tools may write; nothing
   *  else in workRoot is theirs to change, and the shell runs as usual
   *  (agency/agent-workspace.ts, a files-only worktree fence). For a reviewer
   *  that writes throwaway probes but must not touch the code it reviews. */
  writesOnlyUnder?: string;
  /** The folder the task is about (an existing project or repo, or a new
   *  folder name under the workspace). The driver isolates it automatically —
   *  a git repo gets its own worktree, merged back when the run ends — and
   *  refuses roots, the home folder, LAX's source and secret locations. Wins
   *  over workRoot and the definition's LAX worktree. */
  workDir?: string;
  /** Files or folders the run is started to change, relative to its work
   *  folder: claimed for it from the start (agency/agent-workspace.ts), so
   *  other agents writing there are told who is on it. */
  touches?: string[];
  /** A kept worker branch (agent/<id>) this run carries on from: its own
   *  branch starts there, with every commit the earlier worker made. For a
   *  worker that was cancelled, failed or interrupted (agency/agent-workspace.ts). */
  continueBranch?: string;
  /** True when `task` is harness-composed prose (auto-build chunk workers),
   *  not something the user typed. Threaded to the op as
   *  taskProvenance="harness" so the instruction-ledger middleware skips
   *  constraint extraction — harness directives like "Never touch paths
   *  outside it" must never be read as a user workspace-write ban. */
  harnessAuthoredTask?: boolean;
  /** A build's chunk worker that builds (not a reviewer): it may load any
   *  tool its build's lead chat could, less what a delegated worker never
   *  holds (ops/tools/delegated-toolset.ts). Every other spawned agent's
   *  tool list is its whole surface. */
  buildWorker?: boolean;
  /** A build's skeptic or break-it agent: one of the build's agents (never
   *  asked about its files, never waiting on the owner), with its kit as its
   *  whole surface (ops/types.ts routing.buildReviewer). */
  buildReviewer?: boolean;
  /** A run started for one job that ends with that job's report (a build's
   *  worker or reviewer). It is on no team: it starts without the issue, team
   *  and project-brief tools every other spawned agent carries. */
  jobRun?: boolean;
  /** Tools the run may load mid-run beyond its own (a worker kind's reach,
   *  tools/tool-kits.ts WORKER_KITS). Without it a spawned run loads nothing. */
  toolReach?: readonly string[];
  /** The run's branch merges only when the harness's own test run finds
   *  nothing newly failing (agency/merge-gate.ts); otherwise it is kept. */
  mergeGate?: boolean;
  /** Set when another AGENT wrote `task` (the agent_spawn tool): the
   *  delegating op and the user's bans recorded on it. The op is stamped
   *  taskProvenance="agent" and inherits those bans instead of having the
   *  parent model's paraphrase mined for constraints. */
  delegation?: TaskDelegation;
  /** A finished run's conversation (takeRunTranscript) for this run to go on
   *  from: the same worker, its context intact, given `task` as its next
   *  message. Without it a run starts from nothing. */
  priorMessages?: ChatCompletionMessageParam[];
  /** Keep this run's conversation when it ends, for takeRunTranscript. */
  keepTranscript?: boolean;
  /** The parent session's agent started this run with its own tool call and
   *  said it will act on the report (agent_spawn, `when_done: wake_me`;
   *  spawn-when-done.ts): its chat is woken when the run ends, however it
   *  ended (agency/handler-completion.ts). A run whose report is the answer
   *  for the user, or that the owner or a schedule started, leaves it unset. */
  reportsToSpawner?: boolean;
}

/** Handle returned from invokeAgent. Callers poll run status via
 *  AgentRunStore.get(runId) or subscribe to handler events. The runId
 *  matches the Handler's FieldAgent id, so legacy status/cancel tools
 *  (Handler.getAgentStatus, Handler.cancelAgent) accept it directly. */
export interface RunRef {
  /** AgentRun.id — opaque, used to look up history. */
  runId: string;
  /** The definition that was invoked, post-resolution. Useful for the
   *  caller to confirm which role actually ran (e.g. when the requested
   *  name resolved to a fork or override). */
  definition: AgentDefinition;
}
