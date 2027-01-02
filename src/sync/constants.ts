export interface SyncConfig {
  enabled: boolean;
  repoUrl: string;
  tokenSecretName: string;
  interval: "after_chat" | "2min" | "5min" | "15min" | "manual";
  syncSessions: boolean;
  syncWorkspace: boolean;
  syncCronJobs: boolean;
  /** When true (default), sync the mission catalog + schedules across machines.
   *  Files: custom-missions.json, mission-schedules.json. */
  syncMissions: boolean;
  /** When true (default), sync user-built protocols + imported SKILL.md packs
   *  across machines. Protocols live under workspace/protocols/; this toggle
   *  force-syncs that subtree even when syncWorkspace is OFF, so users who
   *  don't want their full workspace propagated can still ship protocols. */
  syncProtocols: boolean;
  autoDownload: boolean;
}

export const DEFAULT_CONFIG: SyncConfig = {
  enabled: false, repoUrl: "", tokenSecretName: "GITHUB_SYNC_TOKEN",
  interval: "after_chat", syncSessions: true, syncWorkspace: false, syncCronJobs: false,
  syncMissions: true, syncProtocols: true, autoDownload: true,
};

/**
 * BRAIN_JSON_FILES entries governed by the syncMissions toggle. Push/pull
 * skip these files when syncMissions is false. Listed by exact filename
 * so a renamed file forces an explicit decision rather than silently
 * carrying old behavior.
 */
export const MISSION_FILES: ReadonlySet<string> = new Set([
  "custom-missions.json",
  "mission-schedules.json",
]);

// syncProtocols no longer gates any file under ~/.lax — protocols live
// under workspace/protocols/ now, and the toggle force-syncs that subtree
// in push-files.ts / pull-files.ts. The old PROTOCOL_FILES / PROTOCOL_DIRS
// sets (covering ~/.lax/custom-protocols.json and ~/.lax/protocols/) were
// retired 2026-05-19 along with the workspace migration.

export const SYNC_EXTENSIONS = new Set([
  ".html", ".css", ".js", ".ts", ".tsx", ".jsx", ".json", ".jsonl", ".md", ".txt",
  ".yaml", ".yml", ".toml", ".svg", ".env.example", ".py", ".sh", ".bat",
  ".sql", ".graphql", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
  ".bmp", ".mp4", ".webm", ".mov", ".mp3", ".wav", ".ogg", ".pdf", ".csv",
  // A theme's fonts and sounds (skins/skin-style.ts, skins/skin-files.ts).
  ".woff2", ".woff", ".ttf", ".otf", ".oga", ".opus", ".m4a", ".aac", ".flac",
]);

export const SKIP_DIRS = new Set([
  "node_modules", ".next", "dist", "build", ".cache", "__pycache__",
  ".git", ".venv", "venv", "sd-server", "models", "checkpoints", "weights",
  // Tooling state that must never ride the sync mirror. Live failure
  // (2026-07-22): container worktrees under workspace/.worktrees carried a
  // .pnpm-store whose project index held a materialized workspace→workspace
  // recursion 16 levels deep; mirrorDir copied ~4 GB of it into sync-repo and
  // every git command there died on Windows path-length limits ("Filename too
  // long"), wedging sync entirely.
  ".worktrees", ".pnpm-store", ".pnpm", ".yarn", ".turbo",
  // Installed dependency trees, not the user's work. site-packages is the
  // Python analogue of node_modules: a voice-synthesis venv under
  // workspace/ put 16,452 of the mirror's 27,250 files inside one, and every
  // push re-hashed all of them. ComfyUI is a checked-out third-party app —
  // reinstallable, ~1k files, and nobody's cross-machine state.
  "site-packages", "ComfyUI",
  // A project's scratch folder: what a build saves beside the code to compare
  // against later. One app's `.local` held a copy of its installed
  // dependencies under a name of its own (`chunk1112-baseline-deps`), so the
  // node_modules rule never saw it: 8,137 of the mirror's 22,131 files
  // (2026-11-28). The owner's call was to skip this one name, not every
  // hidden folder: some of those are real work.
  ".local",
]);

export const MAX_FILE_SIZE = 10_000_000;

// ── Agent-brain sync surface ─────────────────────────────────────────────
//
// Sync's primary mission is BACKUP + restore. A user wiping their
// machine should be able to recover the same look + feel + content of
// their agent. Cross-machine continuity (move from workstation A to B)
// is the same job. These files are the user-level brain state — moods,
// missions, milestones, history — never machine-specific or sensitive.
//
// `BRAIN_JSON_FILES` are flat JSON files at the root of `dataDir`.
// `BRAIN_DIRS` are mirrored as additive trees (no destructive deletes
// unless the file is removed from src), respecting SYNC_EXTENSIONS.
// `BRAIN_BINARY_FILES` are byte-for-byte copies — currently `memory.db`
// for the SQLite memory store. WAL/SHM sidecars are intentionally NOT
// shipped; SQLite reconstructs them on first read and shipping stale
// sidecars can corrupt the DB.
export const BRAIN_JSON_FILES: readonly string[] = [
  "agent-issues.json",
  "agent-projects.json",
  "agent-templates.json",
  "calendar.json",
  "consolidation-log.json",
  "correction-history.json",
  "cross-session-data.json",
  "custom-missions.json",
  "mission-schedules.json",
  "emotional-history.json",
  "language-style.json",
  "milestones.json",
  "orchestration-examples.json",
  "orchestrator-state.json",
  "proactive-patterns.json",
  "shared-history.json",
  "tasks.json",
  "tool-stats.json",
  "trust-engine.json",
  "vulnerable-shares.json",
] as const;

/** Fields of a synced record file that stay on each computer: a push leaves
 *  them out, and a pull keeps this computer's own, or none. A project's
 *  instructions are read as the owner's own words (agent-store/
 *  project-instructions.ts), which nobody who can write the sync repo may give. */
export const FIELDS_NOT_SYNCED: Readonly<Record<string, readonly string[]>> = {
  "agent-projects.json": ["instructions"],
};

// "skills" and "protocols" (under dataDir / ~/.lax) were removed 2026-05-19.
// User protocols now live under workspace/protocols/ and ship via the
// workspace sync (or the syncProtocols-only workspace subset path).
// A personal agent's picture (agents/personal-avatar.ts) travels with the
// agent itself, whose record is agent-templates.json; which chat is its own is
// homed on each computer (agents/personal-chat-home.ts), never synced. Its
// notes (agent-notes/) stay on each computer: the agent reads them as how to do
// its jobs, which makes them a control file the sync may not carry.
export const BRAIN_DIRS: readonly string[] = [
  "agent-avatars",
  "agent-runs",
  "brands",
  "dashboards",
  "skins",
] as const;

// Brain folders holding one folder per item the user can delete (a brand, a
// skin). The mirror never deletes, so a removed item travels as a tombstone
// (tombstones.ts libraryTombstonePaths).
export const TOMBSTONED_BRAIN_DIRS: ReadonlySet<string> = new Set(["brands", "skins"]);

// The brand library (tools/shared/brand-store.ts) keeps a company's Office
// templates beside its logo, and a template is the point of saving one, so
// that tree alone also carries Office files. Widening SYNC_EXTENSIONS itself
// would start mirroring every .docx in the workspace.
export const BRAIN_DIR_EXTENSIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  brands: new Set([...SYNC_EXTENSIONS, ".pptx", ".potx", ".docx", ".dotx", ".xlsx", ".xltx"]),
};

// `memory.db` is intentionally NOT in this list. The SQLite memory
// store routinely sits in the hundreds of MB once a user has accrued
// real history; shipping that through a git sync-repo on every
// after_chat tick would balloon the repo and saturate bandwidth.
// Memory consistency across machines is a Phase-2 concern that needs
// VACUUM INTO compaction, or sqlite3 .dump + gzip, or an external
// blob store. The memory/ directory of markdown files (synced via
// copyToSync's existing memory-mirror block) carries the durable
// long-term notes that matter most; the .db is a derived index.
export const BRAIN_BINARY_FILES: readonly string[] = [] as const;

// Explicit security boundary — these files MUST NEVER be synced. Tokens,
// credentials, and machine-bound encryption keys stay local. Users
// re-create tokens per workstation; that's the security model. Listed
// here so a future maintainer searching for "what about secrets.enc"
// finds an unambiguous answer instead of guessing from omission.
const NEVER_SYNC_DOC: readonly string[] = [
  "master.dpapi",          // Windows DPAPI encryption key — machine-bound
  "secrets.enc",           // Encrypted secrets (decryption key is master.dpapi)
  "secrets.salt",          // Secrets-store salt
  "tokens.json",           // OAuth tokens
  "auth.json",             // Server auth-token file
  "anthropic-auth.json",   // Anthropic OAuth tokens
  "telegram-config.json",  // Bot token
  "whatsapp-auth",         // WhatsApp session credentials
  "voice-auth",            // Voice WS auth state
  "tls",                   // TLS certs / keys
];
void NEVER_SYNC_DOC; // anchored for grep, not used at runtime

// Files that decide what the agent may do on THIS computer, which sync
// neither pushes nor pulls: hooks run commands on every tool call, mcp.json
// starts MCP servers, security.json opens egress, and tool-policy.json rules
// which tools run, and mcp-serve.json decides who may call this machine's
// agent. Older builds synced them, and a pull applied whatever the
// sync repo held, so anything able to write the repo, the agent included,
// could set them here without the user. They are set up on each computer in
// Settings; a pull that finds one in the repo names it in its result.
export const CONTROL_FILES_NOT_SYNCED: readonly string[] = [
  "hooks.json",
  "mcp.json",
  "mcp-serve.json",
  "security.json",
  "tool-policy.json",
];
