/**
 * Every location in the `.lax` data dir, by what an agent write there means.
 *
 * The server trusts what it finds here: settings, schedules, plugins, the
 * programs it runs, the memory it reads into every chat. So the default for a
 * file-tool write anywhere in the data dir is the user's yes
 * (tool-execution/control-file-gate.ts), and only the agent's own working
 * data, which the app stores, serves, shows or plays but never acts on, is
 * written without one. A location missing from this table is put to the user
 * with a generic description, never let through.
 *
 *   "data"    — written with no card. `note` says why that is safe.
 *   "card"    — the user is asked. `note` finishes "…, which <note>." on the card.
 *   "blocked" — a security switch the agent must never flip, refused outright
 *               (lax-control-files.ts isLaxControlFile, enforced by
 *               file-access.ts). `note` is what it switches.
 *
 * `rel` is the location under the data dir, one segment per element, `*`
 * standing for any one segment. A folder entry covers everything inside it,
 * and the longest matching entry wins, so a folder can hold one location
 * that differs from it (workspace/voice-chat, cron/jobs.json,
 * trash/task/…/.manifest.json).
 *
 * lax-data-catalog.contract.test.ts scans src/ for every name joined onto the
 * data dir and fails until a new one is entered here.
 */

export type LaxDataKind = "data" | "card" | "blocked";

export interface LaxDataEntry {
  readonly rel: readonly string[];
  readonly kind: LaxDataKind;
  readonly note: string;
}

function at(kind: LaxDataKind, note: string, ...locations: string[]): LaxDataEntry[] {
  return locations.map((location) => ({ rel: location.split("/"), kind, note }));
}

const REMEMBERS = "is part of what the agent remembers and reads back into your chats";
const INSTRUCTIONS = "holds instructions the agent follows";
const AGENTS = "defines the agents it hands work to: their instructions, tools and schedules";
const SCHEDULE = "decides what the agent runs on its own, and when";
const BROWSER = "is the in-app browser's own profile: its sign-ins, cookies, history and extensions";
const ACCOUNT = "holds a sign-in the app uses for one of your accounts";
const PROGRAMS = "holds programs or models the app runs";
const UPDATES = "holds app updates and what an update puts back";
const AUDIT = "is the security audit trail";
const MCP_TRUST = "decides which MCP server programs the app trusts";
const CHANNELS = "decides who can reach the agent over Telegram or WhatsApp";
const VOICE_ID = "decides whose voice the app recognizes as yours";
const SETTINGS = "holds settings the app reads back";
const RECORDS = "is a record the app keeps of its own work and reads back";
const RUNNING = "is part of the app's running state";

export const LAX_DATA_CATALOG: readonly LaxDataEntry[] = [
  // Each switches part of the leash itself, and the user changes it in
  // Settings or on the Missions page, never through the agent.
  ...at("blocked", "holds your security settings: developer mode, tool approval, the shell switch", "settings.json"),
  ...at("blocked", "holds the app's runtime configuration, including its own access token", "config.json"),
  ...at("blocked", "decides who can sign in to this Agent X from the web, and holds the key their sessions are signed with", "web-door.json"),
  ...at("blocked", "decides which tools the agent may use", "tool-policy.json"),
  ...at("blocked", "decides which websites the agent may reach and which local ports it may use", "security.json"),
  // Removing a mark would let a private chat's work reach a cloud model.
  ...at("blocked", "marks which chats are private, so nothing in them is sent to a cloud AI model", "private-sessions"),
  ...at("blocked", "lists the websites the agent may send data to", "egress-allowlist.json"),
  ...at("blocked", "decides how much the agent may do without asking you", "autonomy-profile.json"),
  ...at("blocked", "decides how much the agent may do without asking you in each chat", "session-permission-choices.json"),
  ...at("blocked", "records your opt-in to manual diagnostic reports", "manual-reports.json"),
  ...at("blocked", "holds local desktop crash reports and identifies unclean exits", "crash-reports"),
  // How the app's last run ended (desktop-contract/desktop-exit.ts): the next
  // crash report states it as the cause.
  ...at("blocked", "records how the app last ended, which its next crash report gives as the cause", "desktop-exit.json"),
  ...at("blocked", "records your consent to run the shell without its sandbox", "sandbox-host-acknowledgement.json"),
  ...at("blocked", "decides whether the app's server starts inside its sandbox", "server-sandbox-boot.json"),
  ...at("blocked", "decides which local ports the shell's network proxy listens on, which the Windows cage permits", "shell-proxy-ports.json"),
  ...at("blocked", "decides which access tokens the app accepts and what each may do", "tokens.json"),
  ...at("blocked", "lists the data flows you approved, which then run without asking", "threat-trust-ledger.json"),
  // The canary tokens every chat's instructions carry (threat/canary-store.ts):
  // a written set would decide what the leak check looks for.
  ...at("blocked", "holds the codes that reveal a leak of the agent's instructions", "prompt-canaries.json"),
  // Which chats ask before outside calls after a leak (threat/chat-restriction.ts):
  // a removed record would end the restriction without the user.
  ...at("blocked", "keeps which chats must ask you before outside calls after a leak was caught", "chat-restrictions"),
  ...at("blocked", "decides which apps may start conversations with your agents, with your powers", "app-chat-grants.json"),
  // Whether this machine serves its agent over MCP, on which port, and the
  // hashed tokens of the machines and apps allowed to call it (mcp-serve/).
  ...at("blocked", "decides whether other machines and apps may call your agent, and which ones", "mcp-serve.json"),
  // What those machines and apps had the agent do (mcp-serve/activity.ts),
  // which also counts each one's turns for the day: removing a day's file
  // would give a caller its day's turns again.
  ...at("blocked", "records what other machines and apps asked your agent to do, which decides how many more turns each may start today", "mcp-serve-activity"),
  // This machine's certificate and key for serving the home network
  // (mcp-serve/cert.ts): a written pair would make the paired machines refuse
  // it, or serve under a key the writer knows. The key is refused to reads
  // too, as an at-rest secret (security/secrets/known-secrets.ts).
  ...at("blocked", "is this machine's identity to the other machines it serves on your home network: its certificate and private key", "tls"),
  // The tasks their asks answered with (mcp-serve/peer-task-store.ts): a
  // rewritten record would hand a caller another reply, or another's task.
  ...at("blocked", "holds the answers other machines and apps are sent when they check on what they asked your agent to do", "mcp-serve-tasks"),
  // Who started each build when it was not you (auto-build/orchestrator/
  // build-starters.ts): a removed entry would make a caller's build yours on
  // its next resume, past that caller's limits and its revoke.
  ...at("blocked", "decides whose builds the app's running builds are, and so which ones stop when you revoke a machine or app", "build-starters.json"),
  // The operator's grants for unsigned plugins (plugin-system/plugin-grants.ts),
  // given only through the operator-only grant route: an agent write here
  // would let it approve its own code into the app's process.
  ...at("blocked", "decides which unsigned plugins' code loads into the app", "plugin-grants.json"),
  // Which chat is a personal agent's (session/agent-binding.ts). That chat
  // holds only its agent's tools, so a write here would lift the fence off it.
  ...at("blocked", "decides which chat belongs to which personal agent, and so which tools that chat may use", "session-agent-bindings.json"),
  // Which chats are rooms and who is in each (rooms/room-store.ts): a write
  // here would turn a chat into a room or put an agent in one, deciding which
  // of the user's agents a message there starts.
  ...at("blocked", "decides which chats are rooms and which of your agents a message there starts", "rooms.json"),
  // The notes left for each personal agent (agents/agent-inbox.ts): a write
  // here could forge a note "from the user", which the agent reads as the
  // user's own words, or wake an agent.
  ...at("blocked", "holds the notes left for your agents, which they read as their senders' words, yours included", "agent-inbox.json"),
  // Each project's instructions (agent-store/project-instructions.ts) reach
  // every chat in it as the user's own words, and only the user writes them.
  // The project tools change the rest of a project.
  ...at("blocked", "holds your projects and the instructions you wrote for each, which its chats read as your own words", "agent-projects.json"),
  // Who each personal agent has written to before (session/agent-contacts.ts):
  // a write here would make a stranger look like someone it already writes to.
  ...at("blocked", "records who each personal agent has written to, which decides when a first message asks you", "agent-contacts.json"),
  // What the user answered to each agent's drafts (agents/approval-record.ts):
  // a write here would make the app suggest freeing an agent that earned none.
  ...at("blocked", "records your answers to each personal agent's drafts, which decides when the app suggests letting it act on its own", "agent-approvals.json"),
  // Each personal agent's notes (memory/agent-notes.ts) are read into that
  // agent's prompt on every turn: a write here by anything but its own notes
  // tool, the app or the user's editor would be a standing instruction to it.
  ...at("blocked", "holds each personal agent's notes, which that agent reads as how you want its jobs done", "agent-notes"),
  // Each personal agent's picture (agents/personal-avatar.ts): only shown,
  // never acted on, but it is the user's choice of face, which agent_change
  // also sets only on their yes; a file write here asks the same.
  ...at("card", "is the picture each of your personal agents shows as its face", "agent-avatars"),
  // A port is an app's browser origin: one written here for another app would
  // hand that app what the first one stored in the browser (app-origins.ts).
  ...at("blocked", "decides which local address each app is served from, which keeps apps apart in the browser", "app-origin-ports.json"),
  // A build's sealed acceptance scenarios: a builder that could change (or
  // read) them would be grading its own work (holdout-seal.ts).
  ...at("blocked", "holds a build's sealed test scenarios, which only the build's judge reads", "holdout"),
  // A build worker's kept conversation (auto-build/loop/worker-conversation.ts):
  // the engine hands it back to that worker, and no other agent reads it.
  ...at("blocked", "holds a build's workers' kept conversations, which only the build engine reads", "auto-build"),
  // Approve on an inbox item runs the call stored with it, as the role stored
  // with it: a forged item would run whatever it hides behind a harmless title.
  ...at("blocked", "holds the calls waiting for your yes, which run when you approve them", "inbox.json"),
  // A mission's own autonomy profile lets its unattended runs act without
  // asking, and the mission tools refuse to grant one (cron/job-authority.ts).
  ...at("blocked", "holds your missions and the autonomy profile each one runs under when no one is watching", "cron/jobs.json"),
  // A forged hold runs a mission at once, or keeps one from ever running (cron/held-jobs.ts).
  ...at("blocked", "decides which of your missions wait for their AI provider and run once it is connected", "held-jobs.json"),
  // A turn named here is read into the user's profile, and the notices here
  // decide whether the user is told their work waits (providers/waiting-work.ts).
  ...at("blocked", "records what waits for an AI provider: what you were told, and which chats the app still learns from", "waiting-work.json"),
  // Every command in it runs again at each launch, with no one asked
  // (tools/kept-process-boot.ts); only the owner keeps a program running.
  ...at("blocked", "holds the programs the app starts again every time it starts", "kept-processes.json"),
  // What chats are told the app itself recorded: the results waiting for a
  // chat's next turn (ops/pending-notification-store.ts) and the background
  // commands it ran and how each ended (tools/process-ledger.ts). A write to
  // either would reach a chat's prompt as the app's own word.
  ...at("blocked", "holds the results of background work that a chat has not been told yet, which it reads as the app's own record", "pending-notifications.json"),
  ...at("blocked", "records the background commands the agent ran and how each ended, which chats are told as the app's own record", "process-sessions.json"),
  // The repository the sync heartbeat pushes memory and chats to over git,
  // a channel the egress gate never sees.
  ...at("blocked", "decides where sync sends your memory and chats", "sync-config.json"),
  // The paired phone's push token and the key that seals its alerts: a write
  // here points every inbox alert at another device, and only the phone app
  // registers or unregisters one (phone-push/index.ts).
  ...at("blocked", "decides which phone the agent's alerts go to, and holds the key that seals them", "phone-push.json"),
  // Alerts quiet hours held: each is sent to the phone when they end, so a
  // write here would ring the phone with whatever text it holds.
  ...at("blocked", "holds the phone alerts waiting for quiet hours to end, which are then sent to your phone", "phone-push-held.json"),
  // Which servers LAX sends a calendar credential to (a CalDAV password, a
  // private iCal link) and under which vault names: a forged entry could send
  // a stored password to a server of its choosing.
  ...at("blocked", "decides which calendar servers LAX reads and which saved passwords it sends them", "calendars.json"),

  // Read back as instructions the app carries out on this computer.
  ...at("card", "runs commands on every tool call", "hooks.json"),
  ...at("card", "decides which MCP servers start", "mcp.json"),
  // A figure marked checked here is skipped by the next figures check.
  ...at("card", "records which figures in your files were fact-checked, so later checks skip them", "figure-checks.json"),
  ...at("card", "decides which MCP servers run trusted on this computer, outside the sandbox", "mcp-local-trust.json"),
  // A remote MCP server's accepted tools (mcp-client/tool-pin.ts): a write
  // here would hand the agent a server's new or changed tools unreviewed.
  ...at("card", "decides which tools of each remote MCP server the agent sees without your review", "mcp-tool-pins.json"),
  ...at("card", MCP_TRUST, "mcp-trust.json", "mcp-signed-manifests.json"),
  ...at("card", "holds plugins, whose code loads into the app when it starts", "plugins"),
  ...at("card", "decides which plugins load into the app when it starts", "plugins/registry.json"),
  ...at("card", "decides whose plugins the app trusts", "trusted-publishers.json"),
  ...at("card", "lists what an undo copies back into your files and git repositories", "rollback"),
  ...at("card", "decides where a restore puts deleted files back", "trash-journal.jsonl", "trash"),
  ...at("card", "decides where a restore puts the agent's deleted files back", "trash/task/*/.manifest.json"),
  ...at("card", "decides which services the agent calls with your saved keys, and at what addresses", "integrations.json"),
  ...at("card", "defines the connectors the agent can call, and what each may reach", "connectors"),
  ...at("card", "lists the dev servers the app started, whose ports the shell may reach", "dev-servers"),
  ...at("card", "records where content came from, which the safety checks rely on", "provenance"),
  ...at("card", "decides which chat accounts count as you", "identity-links.json"),
  // Where the mail watcher stops reading and whom it treats as known: a write
  // could make it skip mail or rank a stranger as someone you know.
  ...at("card", "decides which of your new mail the mail watcher reads and whose mail it treats as from people you know", "mail-watch.json"),
  // What each personal-agent job trigger has seen, and the events kept for a
  // job's next run, which that run is handed (agents/job-triggers.ts).
  ...at("card", "decides when your agents' jobs start on their own and what each run is told happened", "job-triggers.json"),
  // How the user rated mail alerts: a write could silence a sender's alerts.
  ...at("card", "decides which senders' mail the mail watcher stops alerting you about", "mail-ratings.json"),
  // What LAX emailed lately: a write could hide a send, so the same email
  // goes out again without the repeat question (tools/email-repeat-check.ts).
  ...at("card", "decides which emails LAX asks you about before sending the same thing again", "email-sent.json"),
  // Each flight's last known status: a write could hide a delay or cancellation.
  ...at("card", "decides which flight changes the travel watcher has already told you about", "travel-watch.json"),
  ...at("card", "is the sync copy that the next sync merges into this computer", "sync-repo"),
  ...at("card", "is where the app signs in to a git remote for you, on settings it writes there", "git-sign-in"),
  ...at("card", "holds the configuration the app hands to the helper programs it starts", "tmp"),
  ...at("card", "holds the sign-in link the app points you to", ".startup-url"),
  ...at("card", "holds the uninstall script the app runs when you remove it", "uninstall"),
  ...at("card", "decides what autopilot runs", "autopilot.config.json"),
  ...at("card", "decides what a self_edit undo rolls back", "last-self-edit-merge.json"),
  ...at("card", "holds your apps' data and permissions, and their signed audit trail", "apps"),
  ...at("card", "holds snapshots of your apps that a restore copies back", "app-snapshots"),
  ...at("card", "holds downloads the app is still checking before you get them", "browser-quarantine"),
  ...at("card", "holds the agent's queued and running work, which the app resumes", "operations", "operation-batches"),
  ...at("card", "lists the chat turns the app saves to their chats when it next starts", "unsaved-chat-turns"),
  ...at("card", PROGRAMS, "models", "pocket-tts", "python-voice", "python-chatterbox", "python-voxcpm", "runtime", "workspace/voice-chat"),
  ...at("card", UPDATES, "updates", "update-rollback", "update-rollback-superseded", "backups", "installed-source.json", "update-history.json", "update-health.json", "update-timing.json", "desktop-prebuild-pending.json", "update-interrupted.json", "update-from-phone.json", "deps-install-pending.json", "boot-status.json"),
  ...at("card", SCHEDULE, "cron", "custom-missions.json", "mission-schedules.json", "autopilot"),
  ...at("card", AGENTS, "agent-templates.json", "project-rosters.json"),
  ...at("card", INSTRUCTIONS, "skills", "protocols", "custom-protocols.json", "protocol-variables.json", "protocol-prefs", "orchestration-examples.json"),
  ...at("card", CHANNELS, "telegram-config.json", "whatsapp-config.json"),
  ...at("card", VOICE_ID, "voice-auth", "speakers"),
  ...at("card", BROWSER, "chrome-profile", "chrome-profile-pw", "chrome-chat-profiles", "browser-history.json", "browser-bookmarks.json",
    "browser-continuity-state.json", "browser-continuity-cache-state.json", "browser-signed-in-state.json"),
  ...at("card", "is a scheduled job's own browser profile: the sign-ins, cookies and history its runs keep", "browser-job-profiles"),
  ...at("card", "is a personal agent's own browser profile: the sign-ins, cookies and history that agent keeps", "browser-agent-profiles"),
  ...at("card", "is a code worker's own browser for one run, signed out and wiped when the run ends", "browser-run-profiles"),
  // agency/folder-repo.ts: a commit on a mirror's main is copied into the
  // folder it mirrors, so a write there reaches the owner's files.
  ...at("card", "holds the copies of your plain folders that workers change, whose merged files are copied back into the folder", "folder-repos"),
  ...at("card", ACCOUNT, "anthropic-auth.json", "xai-auth.json", "agentxos-account.json", "agentxos-identity.json", "email.json",
    "secrets-vault.json", "whatsapp-auth"),
  ...at("card", "decides which app an integration's sign-in goes through, by its client ID and secret", "oauth-clients.json"),
  ...at("card", AUDIT, "audit"),
  ...at("card", REMEMBERS, "memory", "memory.db", "memory-backups", "memory-atlas.cache.json", "memory-compressed", "memory-tiers.json", "sessions",
    "sessions-archive", "dream-state.json", "consolidation-log.json", "cross-session-data.json", "capability-gaps.jsonl", "known-failures.json",
    "contradiction-history.json", "correction-history.json", "corrections.json", "emotional-history.json", "inside-references.json",
    "language-style.json", "milestones.json", "narratives.json", "proactive-patterns.json", "schedule-profile.json",
    "shared-history.json", "topic-frequencies.json", "trust-engine.json", "unspoken-detector.json", "upcoming-events.json",
    "vulnerable-shares.json", "vulnerability-shares.json", "calendar.json", "tasks.json"),
  // The brand library (tools/shared/brand-store.ts): each company's look,
  // applied to every Office file made for it.
  ...at("card", "holds your saved brands, the looks applied to the documents made for each company", "brands"),
  // The skin library (skins/skin-store.ts): the user's own looks for the app window.
  ...at("card", "holds your own themes for this app's window: backgrounds, colors and moving layers", "skins"),
  ...at("card", SETTINGS, "bridge-voice-prefs.json", "office-theme.json", "office-theme.json.migrated", "deck-designs.json", "tool-timeouts.json", "model-capabilities.json",
    "model-profiles", "local-context-sizing.json", "local-model-certifications.json", "session-model-pins.json", "session-worktrees.json"),
  // The pins and the dragged order (session/sidebar-order.ts): what the lists
  // show, never what a chat may do. The agent moves a chat through its tool.
  ...at("card", "keeps which chats you pinned and the order you put your chats, projects and folders in", "sidebar-order.json",
    "sidebar-order.json.last-good", "sidebar-order.json.unreadable"),
  // The tools each chat has loaded, in the order it loaded them
  // (agent-request/prepare-request/session-tool-memory.ts): read back at the
  // chat's next turn to send it the same tool list.
  ...at("card", "holds which tools each chat has loaded, which it is sent again at its next turn", "session-tools"),
  // The parts of each chat's system prompt held for the chat
  // (context/session-prompt-pins.ts): read back into that prompt as they are.
  ...at("card", "holds parts of each chat's instructions and memory context, which it is sent again at its next turn", "session-prompt-pins"),
  // What agents working in parallel tell each other (agency/work-claims.ts,
  // handover-notes.ts): read back into their prompts and their write checks.
  ...at("card", "holds what your agents tell each other about the work each is doing, which they read back", "coordination"),
  ...at("card", RECORDS, "action-log", "active-orchestrators.json", "agent-issues.json", "agent-runs", "answered-messages.json", "app-build-workflows.json", "context-readings.json",
    "auto-delegate-decisions.jsonl", "crash-log.json", "dashboards", "db.sqlite", "install-report.json", "marketplace-cache.json",
    "migration-version.json", "orchestrator-state.json", "p1-metrics.json", "prompt-captures", "provider-health.json", "restart-notify.json",
    "run-traces", "sync-state", "telemetry", "tool-rag-cache.json", "tool-stats.json", "usage-log.json", "user-notices.json",
    "voice-timeline"),
  ...at("card", RUNNING, "run", "cr", "server.pid", ".doctor-check", ".startup-test-probe"),
  // tools/read-state-store.ts: an entry here lets an edit through the
  // stale-read guard without a re-read, so a forged one would skip it.
  ...at("card", "records which files each chat has read, and lets the agent edit them without reading them again", "read-state"),
  // agency/merge-gate-run.ts: the base's test results a code worker's branch
  // is held to; a forged baseline would let a branch that broke tests merge.
  ...at("card", "holds the test results a worker's change must match before it merges", "merge-gate"),
  // agency/merge-ledger.ts: each worker merge's before and after commits,
  // which an undo or redo moves the project's branch to.
  ...at("card", "records the merges your workers made, which an undo or redo moves your project back or forward to", "agency"),

  // The agent's working data: stored, served, shown or played, never acted on.
  ...at("data", "the agent's workspace, where it keeps one inside the data folder: its everyday write zone", "workspace"),
  // agency/worktree-core.ts: an instance on a data dir of its own keeps its
  // worktrees here. A worker's copy of a project, its working space as the
  // workspace is; nothing in it reaches the project but through a merge and its checks.
  ...at("data", "the agent's copies of your projects, which reach a project only through a merge and its checks", "worktrees"),
  ...at("data", "files you attach and media the agent makes, served back to you and never read as instructions", "uploads"),
  ...at("data", "copies of images fetched for the agent to look at", "image-cache"),
  ...at("data", "screen recordings kept for you to watch", "recordings"),
  ...at("data", "the short sounds voice chat plays", "audio-cues"),
  ...at("data", "scratch audio for voice chat, deleted after use", "voice-tmp"),
  ...at("data", "transcripts of recordings, written by the background transcription job and read back as quoted text", "transcripts"),
  ...at("data", "diagnostic logs, read to explain a failure and never acted on", "logs", "sidecars"),
];

/** What Local Agent X does with a data-dir location the table does not name. */
export const UNLISTED_LAX_NOTE = "Local Agent X keeps for itself and reads back";

function matches(rel: readonly string[], below: readonly string[]): boolean {
  return rel.length <= below.length && rel.every((seg, i) => seg === "*" || seg === below[i]);
}

/**
 * The entry for a location given as its lowercased segments below the data
 * dir, or null when the table does not name it.
 */
export function laxDataEntry(below: readonly string[]): LaxDataEntry | null {
  let best: LaxDataEntry | null = null;
  for (const entry of LAX_DATA_CATALOG) {
    if (matches(entry.rel, below) && (!best || entry.rel.length > best.rel.length)) best = entry;
  }
  return best;
}
