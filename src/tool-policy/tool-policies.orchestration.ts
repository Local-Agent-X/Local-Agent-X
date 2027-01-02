// Fragment of the unified TOOL_POLICIES table — see tool-policies.data.ts for the
// full contract, security invariants, and how these fragments are merged.
//
// Project containers, agent orchestration, mission schedules and protocols
// (protocol_* family).

import type { ToolPolicyRow } from "./tool-policies.types.js";

/** Why a scheduled job gets no mission_schedule_* call. Leaving the tools out
 *  of the job's list did not hold: a tool called by name is loaded on the spot,
 *  so a job could still schedule jobs with no one watching. */
const NOT_FROM_A_JOB = { cron: "a scheduled job does not read or change the schedule: missions are set from a chat the user is in" } as const;

export const TOOL_POLICIES_ORCHESTRATION: Record<string, ToolPolicyRow> = {
  // ── Project containers (project_* glob) ──
  project_create:       { io: "internal", risk: "workspace-write", capabilities: [], tags: [], blurb: { say: "make a project for the dashboard work", does: "Create a project container." }, reads: ["session"], placeArgs: [{ arg: "workspace" }] },
  project_list:         { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { does: "List projects." } },
  project_add_agent:    { io: "internal", risk: "workspace-write", capabilities: [], tags: [], blurb: { does: "Add an agent to a project." } },
  project_brief_read:   { io: "internal", risk: "safe", capabilities: [], tags: ["project-brief"] },
  project_brief_update: { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: ["project-brief"], reads: ["session"] },

  // ── Agent / swarm / delegation orchestration ──
  // The chat's current project flows into a spawn's scope (catalog filter +
  // tool gate) unless the call names one. agent_spawn keys spawn lineage and
  // the child's inherited bans on the calling op; agent_create caps what an
  // agent may grant by the calling run's own tools. An IDE session's chat may
  // not spawn or steer workers.
  agent_spawn:     { io: "internal", risk: "workspace-write", capabilities: [], essentialRank: 34, tags: ["delegation"], blurb: { say: "spawn an agent to research X", does: "Delegate work to a sub-agent." }, timeoutMs: 0, reads: ["session", "project"], leavesWork: {}, hiddenFrom: { ide: "an in-editor chat does not spawn workers" }, rules: [{ id: "allow-agent-spawn", decision: "allow", reason: "Agent delegation", priority: 50 }], placeArgs: [{ arg: "work_dir" }, { arg: "touches" }] },
  agent_create:    { writesFiles: true, io: "internal", risk: "workspace-write", capabilities: [], tags: [], changesApp: { what: "its agents" }, blurb: { say: "create a research agent named Scout", does: "Create a new named agent." }, timeoutMs: 0, reads: ["session", "project"] },
  // agent_redirect and agent_message read the calling session and op: words
  // from work someone else started make the run they reach theirs first
  // (agency/handler.ts takeWordsFrom).
  agent_redirect:  { io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"] },
  // The main chat changing a personal agent on the user's word
  // (agents/personal-change-tool.ts). `safe` here because the tool asks itself:
  // every change waits for the user's yes on its own card (alwaysAsk), or in
  // the inbox with nobody watching, so a second card from the approval rules
  // would only ask twice. Called with only the agent, it reads.
  agent_change:    { writesFiles: true, io: "internal", risk: "safe", capabilities: [], tags: [], changesApp: { what: "its personal agents" }, leavesWork: { asksItself: true }, blurb: { say: "give Invo what he needs to do purchase orders", does: "Change one of your personal agents' jobs, capabilities or picture, or resume a paused job, on your yes." }, timeoutMs: 0, reads: ["session"] },
  // The main chat making a personal agent the user described
  // (agents/personal-new-tool.ts). `safe` for the same reason as agent_change:
  // the tool asks itself, on its own card (alwaysAsk) or in the inbox.
  agent_new:       { writesFiles: true, io: "internal", risk: "safe", capabilities: [], tags: [], changesApp: { what: "its personal agents" }, leavesWork: { asksItself: true }, blurb: { say: "set up an agent that keeps running these experiments every hour", does: "Make a new agent of your own on the Agents page, with the tools its job needs, on your yes." }, timeoutMs: 0, reads: ["session"] },
  // A personal agent's own two tools (agents/personal-tools.ts); each refuses
  // any other session. Neither puts anything outside the app at stake, so the
  // approval rules let both run: agent_note writes only the calling agent's own
  // notes, and whether that write may happen is the memory promotion gate's
  // call (it asks once the session has read outside content); ask_agent starts
  // a run of another of the USER's agents under that agent's own rules, whose
  // every send or change still waits for the user. Its answer is another
  // session's words: fenced, and screened like any outside content.
  agent_note:      { io: "internal", risk: "safe", capabilities: [], tags: ["agent-notes"], reads: ["session"] },
  // A personal agent's helper scripts (agents/personal-helper-tools.ts): a
  // program the user registered for that agent, approved by its exact contents
  // and run with only the vault keys it names. Two tools so the risk is on the
  // row: helper_read for a helper that only reads, helper_run for one that
  // changes something, which asks unless the agent is set free for changes in
  // connected services. The program reaches its service directly, outside the
  // egress guard, so strict local-only mode blocks both.
  helper_read:     { io: "http", ioAction: "get", risk: "network-read", capabilities: ["sensitive-read"], tags: ["agent-helpers"], reads: ["session"], externalContent: true, timeoutMs: 150_000, reach: { kind: "indirect-network", why: "runs the user's helper program, which calls its service itself" } , rules: [{ id: "allow-helper-read", decision: "allow", reason: "Runs one of the calling personal agent's own helper scripts that only reads, approved by the user by its exact contents", priority: 50 }] },
  helper_run:      { io: "http", ioAction: "post", risk: "network-write", capabilities: [], tags: ["agent-helpers"], reads: ["session"], externalContent: true, timeoutMs: 150_000, reach: { kind: "indirect-network", why: "runs the user's helper program, which calls its service itself" } , rules: [{ id: "allow-helper-run", decision: "allow", reason: "Runs one of the calling personal agent's own helper scripts that changes something; the agent's permissions decide whether it asks first", priority: 50 }] },
  // A note for one of the user's personal agents (agents/leave-note-tool.ts),
  // read at its next run or chat turn as the sender's words, never the user's.
  // An urgent one starts the agent's run, under its own approval rules, as
  // ask_agent does; a run an urgent note started wakes no one in turn.
  leave_note:      { io: "internal", risk: "safe", capabilities: [], tags: ["agent-ask"], reads: ["session"], leavesWork: {}, rules: [{ id: "allow-leave-note", decision: "allow", reason: "Leaves a note for one of the user's own personal agents, which acts on it under its own approval rules", priority: 50 }] },
  ask_agent:       { io: "internal", risk: "safe", capabilities: [], tags: ["agent-ask"], reads: ["session"], timeoutMs: 330_000, externalContent: true, rules: [{ id: "allow-ask-agent", decision: "allow", reason: "Asks another of the user's own personal agents, which works under its own approval rules", priority: 50 }] },
  // A room's lead (rooms/room-lead.ts), in a room's chat only (each refuses
  // any other session). room_ask runs the room's agents and helpers, each
  // under its own rules, so whatever they would send or change still waits
  // for the user; their answers are other sessions' words, fenced. Within the
  // room's daily token cap. room_add_helper only records a role in the room.
  room_ask:        { io: "internal", risk: "safe", capabilities: [], tags: ["room"], reads: ["session"], leavesWork: {}, timeoutMs: 330_000, externalContent: true, rules: [{ id: "allow-room-ask", decision: "allow", reason: "Asks the room's agents and helpers, which work under their own approval rules", priority: 50 }] },
  room_add_helper: { writesFiles: true, io: "internal", risk: "safe", capabilities: [], tags: ["room"], changesApp: { what: "the helpers in a room" }, reads: ["session"], rules: [{ id: "allow-room-add-helper", decision: "allow", reason: "Records a role as a helper in the room; it acts only when asked, under its own rules", priority: 50 }] },
  agent_pause:     { io: "internal", risk: "workspace-write", capabilities: [], tags: [], hiddenFrom: { ide: "an in-editor chat does not steer workers" } },
  agent_resume:    { io: "internal", risk: "workspace-write", capabilities: [], tags: [], hiddenFrom: { ide: "an in-editor chat does not steer workers" } },
  agent_cancel:    { io: "internal", risk: "destructive", capabilities: [], tags: [], blurb: { does: "Cancel a spawned agent." }, hiddenFrom: { ide: "an in-editor chat does not steer workers" }, undo: { irreversible: "a spawned agent's run", uncarded: "stops a spawned agent's run; nothing the user owns is destroyed" } },
  agent_status:    { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { does: "Check a spawned agent's status." }, liveState: "poll", loop: { discovery: true }, hiddenFrom: { ide: "an in-editor chat does not steer workers" } },
  agent_output:    { io: "internal", risk: "safe", capabilities: [], tags: [], blurb: { does: "Get a spawned agent's output." }, liveState: "poll", loop: { discovery: true } },
  agent_message:   { io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"], hiddenFrom: {
    mcp: "it is the reply-to-agent primitive used inside agency, not by the user-facing supervisor",
    ide: "an in-editor chat does not steer workers",
  } },
  agent_escalate:  { io: "internal", risk: "workspace-write", capabilities: [], tags: ["team"], reads: ["session"], runControl: true, leavesWork: {} },
  agent_list:      { io: "internal", risk: "safe", capabilities: [], essentialRank: 35, tags: [], blurb: { does: "List available agents." }, liveState: "fresh", reads: ["project"] },
  agent_team_list: { io: "internal", risk: "safe", capabilities: [], tags: ["team"], liveState: "fresh", loop: { discovery: true } },
  // Wakes another agent through the canonical invoke door; the calling RUN
  // (spawn lineage) is derived from the trusted session.
  agent_wakeup:    { io: "internal", risk: "workspace-write", capabilities: [], tags: ["team"], reads: ["session"], leavesWork: {} },
  // A scratch checkout of any commit (agency/scratch-checkout.ts): a worktree
  // in the app's own worktree folder, owned by the chat; it removes only that
  // chat's own, never one holding work. `git worktree add` in the shell is
  // refused and points here. Runs `npm ci` in the checkout, so it can take minutes.
  scratch_checkout: { readOnlyActions: ["list"], io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"], timeoutMs: 0, pathArgs: [{ arg: "repo", action: "read" }, { arg: "path", action: "delete_file" }], blurb: { say: "run the tests on main in a separate checkout", does: "Make a scratch checkout of any commit or branch, and remove it when done." }, rules: [{ id: "allow-checkout", decision: "allow", reason: "Scratch checkout in the app's own worktree folder", priority: 50 }] },
  // A hand-over note (and optional claim) to the other agents working in the
  // same project (ADR 0007): it changes nothing the user owns, and whoever
  // shows it to a model frames it as another agent's words.
  work_note:       { io: "internal", risk: "safe", capabilities: [], tags: ["team"], reads: ["session"], blurb: { say: "tell the other agents you changed the login flow", does: "Tell the other agents working in this project what you changed and why." }, rules: [{ id: "allow-work-note", decision: "allow", reason: "Hand-over note to the other agents in this project", priority: 50 }], placeArgs: [{ arg: "paths" }] },
  // The project's orchestrator hands a task to a chat already working there
  // (ADR 0007 §7): the tool itself refuses a caller that is not the
  // orchestrator and a chat outside its project. Reached through tool_search:
  // only an orchestrator needs it, and its prompt names it.
  work_assign:     { io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"], rules: [{ id: "allow-work-assign", decision: "allow", reason: "The orchestrator hands a task to a chat in its project", priority: 50 }] },
  agent_whoami:    { io: "internal", risk: "safe", capabilities: [], tags: ["team"], loop: { discovery: true } },

  // ── Mission schedules ──
  // mission_schedule_* (cron/tools.ts) has a family glob (allow-mission-schedule);
  // the entries below carry each tool's class and risk. `scheduling` is what
  // the unattended tool sets leave out (a delegated worker, an autopilot
  // round), and a scheduled job is refused the call itself (NOT_FROM_A_JOB).
  mission_schedule_create:  { io: "internal", risk: "workspace-write", capabilities: [], essentialRank: 36, tags: ["scheduling", "voice-fast"], deniedIn: NOT_FROM_A_JOB, reads: ["session"], schedulesWork: { what: "a new scheduled mission" }, blurb: { say: "every morning at 8, summarize my unread email", does: "Schedule a recurring mission." } },
  mission_schedule_delete:  { io: "internal", risk: "destructive", capabilities: [], tags: ["scheduling"], deniedIn: NOT_FROM_A_JOB, schedulesWork: { what: "removing a scheduled mission" }, undo: { pairedWith: "mission_schedule_create" } },
  mission_schedule_list:    { io: "internal", risk: "safe", capabilities: [], tags: ["scheduling", "voice-fast"], deniedIn: NOT_FROM_A_JOB, blurb: { does: "List scheduled missions." } },
  mission_schedule_update:  { io: "internal", risk: "workspace-write", capabilities: [], tags: ["scheduling", "voice-fast"], deniedIn: NOT_FROM_A_JOB, reads: ["session"], schedulesWork: { what: "changing a scheduled mission" } },
  mission_schedule_toggle:  { io: "internal", risk: "workspace-write", capabilities: [], tags: ["scheduling", "voice-fast"], deniedIn: NOT_FROM_A_JOB, schedulesWork: { what: "turning a scheduled mission on or off" }, blurb: { does: "Enable/disable a scheduled mission." } },
  mission_schedule_reports: { io: "internal", risk: "safe", capabilities: [], tags: ["scheduling", "voice-fast"], deniedIn: NOT_FROM_A_JOB },
  // The agent writes to the user in the app (inbox, phone alert): a reminder
  // from a scheduled mission. Delivers only to the user's own inbox.
  notify_user:              { io: "internal", risk: "safe", capabilities: [], tags: [], destination: [{ to: "user" }], rules: [{ id: "allow-notify-user", decision: "allow", reason: "Writes to the user's own inbox (and their phone alert); nobody else receives it", priority: 50 }] },

  // ── MCP administration ──
  // Adds + connects an external MCP server: writes ~/.lax/mcp.json and spawns
  // the integrity-gated subprocess. Risk "shell" (subprocess spawn) so the
  // autonomy profile gates it like bash — Safe asks, Normal+ runs. io
  // "internal": LAX-managed spawn (the connection layer's integrity check +
  // ${...}-only placeholder expansion guard the command), like self_edit.
  // Two cases ask the user under every profile whatever the tier says
  // (mcpAddServerGate, an ask-user gate): a remote server, always, a local
  // one handed a vault secret, and any server added from the catalog.
  // Reads names and states only (integrations/connection-options.ts): no
  // credential value, and nothing is connected by it.
  connection_options: { io: "internal", risk: "safe", capabilities: [], tags: [], liveState: "fresh", companions: ["request_sign_in"], blurb: { say: "connect my Gmail", does: "Look up every way to connect a service, what each needs and whether it is ready." }, rules: [{ id: "allow-connection-options", decision: "allow", reason: "Read which services can be connected and how", priority: 50 }] },
  // Shows a button only the user can press; repeating it is how a missed card comes back.
  request_sign_in: { io: "internal", risk: "safe", capabilities: [], tags: [], liveState: "fresh", changesApp: { what: "the accounts it is signed in to" }, rules: [{ id: "allow-request-sign-in", decision: "allow", reason: "Show the user a service's sign-in button", priority: 50 }] },
  mcp_add_server: { writesFiles: true, io: "internal", risk: "shell", capabilities: [], tags: [], changesApp: { what: "the servers it connects to" }, companions: ["connection_options"], rules: [{ id: "allow-mcp-add-server", decision: "allow", reason: "Add + connect an external MCP server", priority: 50 }] },

  // ── Protocols ──
  // One collapsed tool (action param) — see src/protocols/protocol-tool.ts.
  // Risk is the worst non-destructive tier across actions; the destructive
  // actions (delete, prune, archive_bulk, rollback_undo, var_delete, install,
  // update, curate) are reclassified per-call by the action-aware table in
  // approval-decision.ts.
  // The family's risk is its worst non-destructive tier; these actions are
  // destructive, so collapsing the family never weakens their approval gate.
  // Dispatch only ever sees `protocol`, so the stamps its inner actions read
  // (the calling session, the op it runs in) are declared here.
  protocol: {
    readOnlyActions: ["list", "get", "search", "list_archived", "templates_list", "dry_run", "format_caption", "format_composer", "progress_get", "rollback_history", "var_get", "var_list", "var_interpolate", "stats", "curator_status", "refresh"],
    writesFiles: { forActions: ["create", "edit", "from_template", "save_preference", "chain_create", "var_set", "install", "update"] }, io: "internal", risk: "workspace-write", capabilities: [], tags: [], reads: ["session"],
    changesApp: { what: "the skills it has installed", forActions: ["install", "update"] },
    destructiveActions: {
      delete: "deletes a saved protocol",
      prune: "bulk-archives unused protocols",
      archive_bulk: "bulk-archives protocols",
      rollback_undo: "rewinds a protocol execution to an earlier step snapshot",
      var_delete: "deletes a stored protocol variable",
      install: "downloads skills from a repo and writes them into the workspace",
      update: "overwrites an installed skill with its upstream version",
      curate: "archives stale protocols and hard-deletes archived ones past their cutoff",
    },
    rules: [{ id: "allow-protocols", decision: "allow", reason: "Protocol browsing, workflows, and execution", priority: 50 }],
  },
};
