import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { MIN_MAX_ITERATIONS, type LAXConfig } from "./types.js";
import { getLaxDir } from "./lax-data-dir.js";
import { DESKTOP_ENV } from "./desktop-contract/env.js";
import { atomicWriteFileSync } from "./util/json-store.js";
import { appSecretSource, registerRedactedSecretValue } from "./security/secrets/known-secrets.js";
import {
  deOneDrive,
  isCloudStoragePath,
  isCloudSyncedDir,
  localOnlyWorkspace,
  migrateWorkspace,
  ensureWorkspaceLink,
} from "./workspace/lifecycle.js";
import { unsafeWorkspaceReason } from "./workspace/workspace-location.js";

import { createLogger } from "./logger.js";
const logger = createLogger("config");

// PROFILE_DEFAULTS moved to config-profiles.ts; re-exported so existing
// `import { PROFILE_DEFAULTS } from "./config"` callers keep working.
import { PROFILE_DEFAULTS } from "./config-profiles.js";
export { PROFILE_DEFAULTS };

import { startConfigDirWatcher } from "./config-loader.js";
import { writeManifest, startManifestWatcher } from "./manifest-generator/index.js";

// The zod schema (field shapes, bounds, defaults — incl. the system-prompt
// default) moved to config-schema.ts, same LOC-ceiling split as config-profiles.
import { configSchema, DEFAULT_OLLAMA_URL } from "./config-schema.js";
import { isLocalModelQualificationBoot } from "./qualification-boot.js";

// ── Boot-time side effects (explicit) ──
// writeManifest + the two hot-reload watchers used to run AT IMPORT TIME,
// so any of config.ts's ~74 importers transitively wrote config/app-manifest.json
// and started fs watchers — unit tests couldn't import config purely, and
// standalone entrypoints (doctor, test-suite) picked up watchers they never
// wanted. Importing this module is now side-effect free; the server boot path
// (src/index.ts) calls initConfig() once, right where the import-time execution
// used to happen. Idempotent: the guard (plus each callee's own internal guard)
// makes a second call from another entrypoint a no-op.
let _initialized = false;

export function initConfig(): void {
  if (_initialized) return;
  _initialized = true;
  if (isLocalModelQualificationBoot()) return;
  // Generate manifest and start watchers for hot-reload
  writeManifest();
  startConfigDirWatcher();
  startManifestWatcher();
}

// The env var that overrides `authToken` from config.json — exported so
// standalone entrypoints (test-suite) honor the same name, not a lookalike.
export const AUTH_TOKEN_ENV = "LAX_AUTH_TOKEN";

function getConfigDir(): string {
  const dir = getLaxDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

export function getConfigPath(): string {
  return join(getConfigDir(), "config.json");
}

/**
 * config.json as it is on disk: every key, including the ones only the desktop
 * shell writes. Empty when the file is missing or unreadable.
 */
export function readConfigFile(configPath = join(getLaxDir(), "config.json")): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Missing or corrupt config.json.
  }
  return {};
}

// The env var that overrides `ollamaUrl` from config.json. A worker the process
// backend starts receives the server's running value through it.
const OLLAMA_URL_ENV = "LAX_OLLAMA_URL";

/**
 * The Ollama endpoint this install is configured for, read fresh: the
 * LAX_OLLAMA_URL override when set, else config.json's `ollamaUrl`, else the
 * default. loadConfig applies the same override, so this is the running
 * config's value in the server, in a worker it starts, and on a thread that
 * has no running config of its own (the egress worker). The network policy's
 * loopback carve-out reads it here; a copy of the rule there ignored the
 * override and admitted config.json's port while the server used another.
 */
export function configuredOllamaUrl(): string {
  const override = process.env[OLLAMA_URL_ENV];
  if (override) return override.trim();
  const onDisk = readConfigFile().ollamaUrl;
  return typeof onDisk === "string" ? onDisk.trim() : DEFAULT_OLLAMA_URL;
}

function generateAuthToken(): string {
  return randomBytes(32).toString("hex"); // 256-bit token
}

/**
 * Mint a new operator credential and persist it: the runtime config and
 * config.json agree before this returns. The credential never expires on its
 * own (rbac.ts), so rotation is the one control against a leaked token — the
 * caller re-keys the RBAC entry and restarts the server, since the WebSocket
 * upgrade and the desktop window hold the token they booted with.
 */
export function rotateAuthToken(): string {
  const config = getRuntimeConfig();
  config.authToken = generateAuthToken();
  registerRedactedSecretValue(config.authToken, appSecretSource("operator-token"));
  saveConfig(config);
  return config.authToken;
}

/** The workspace for a process that is not the app starting: where config.json
 *  says, or the default for a place no workspace may have. Nothing on disk changes. */
function readWorkspaceLocation(config: ReturnType<typeof configSchema.parse>): void {
  if (unsafeWorkspaceReason(resolve(config.workspace))) config.workspace = "./workspace";
}

/**
 * The app's own start: decide where the agent's workspace lives and set `config.workspace` to it:
 * move a legacy or cloud-synced workspace onto local disk, refuse an unsafe
 * one, and link <cwd>/workspace to the result. A new location is recorded
 * through `applyDiskMutation`; one set by LAX_WORKSPACE (`workspaceEnv`)
 * stays the running value.
 */
function settleWorkspaceLocation(
  config: ReturnType<typeof configSchema.parse>,
  diskRaw: Record<string, unknown>,
  workspaceEnv: string | undefined,
  applyDiskMutation: (updates: Record<string, unknown>) => void,
): void {
  const allowWorkspaceMutation = !isLocalModelQualificationBoot();

  // Workspace location. The packaged desktop app sets LAX_DOCUMENTS_DIR so the
  // agent workspace lives in the user's Documents (findable in Finder/Explorer,
  // survives updates) instead of the hidden install dir that "./workspace"
  // resolves into. When the saved value is still the legacy default, move any
  // existing files over once and persist the absolute path — after that the
  // value is non-legacy and this never runs again. Dev / standalone server
  // (no LAX_DOCUMENTS_DIR) keeps "./workspace".
  const docsDirRaw = process.env[DESKTOP_ENV.DOCUMENTS_DIR];
  const docsDir = docsDirRaw ? deOneDrive(docsDirRaw) : undefined;
  // iCloud-synced Documents (macOS) → keep the high-write workspace on
  // local-only disk instead of seeding it into a sync engine that evicts
  // files; otherwise nest under ~/Documents/Local Agent X/workspace so the
  // "Local Agent X" container mirrors the repo layout (workspace/ holds
  // apps/, images/, videos/, downloads/, …) and the cwd↔workspace junction
  // bridges two identically-named "workspace" dirs.
  const defaultWorkspace = (): string => {
    if (!docsDir) return "./workspace";
    return isCloudSyncedDir(docsDir) ? localOnlyWorkspace() : join(docsDir, "Local Agent X", "workspace");
  };
  const legacyWorkspace = diskRaw.workspace === undefined || diskRaw.workspace === "./workspace";
  if (allowWorkspaceMutation && docsDir && !workspaceEnv && legacyWorkspace) {
    const newWorkspace = defaultWorkspace();
    migrateWorkspace(resolve(config.workspace), newWorkspace);
    config.workspace = newWorkspace;
    applyDiskMutation({ workspace: newWorkspace });
  }

  // Self-heal a workspace that was previously persisted into OneDrive (older
  // build, or a manual migration). The bad path is already saved as an
  // absolute value, so the legacy-only block above won't catch it — correct it
  // here and move the data onto the real disk.
  const diskWorkspace = typeof diskRaw.workspace === "string" ? diskRaw.workspace : "./workspace";
  const healed = deOneDrive(diskWorkspace);
  if (allowWorkspaceMutation && healed !== diskWorkspace) {
    migrateWorkspace(resolve(diskWorkspace), resolve(healed));
    if (!workspaceEnv) config.workspace = healed;
    applyDiskMutation({ workspace: healed });
  }

  // macOS analogue: self-heal a workspace persisted under a cloud-synced
  // Documents (older build, or iCloud "Desktop & Documents" switched on after
  // install) by relocating it to local-only disk. The workspace inherits the
  // sync from its parent Documents dir, so check the parent's identity as well
  // as the path itself (third-party File Providers live under CloudStorage).
  if (allowWorkspaceMutation && process.platform === "darwin") {
    const savedWorkspace = typeof diskRaw.workspace === "string" ? diskRaw.workspace : "./workspace";
    const ws = resolve(savedWorkspace);
    if (isCloudStoragePath(ws) || isCloudSyncedDir(dirname(ws))) {
      const local = localOnlyWorkspace();
      if (resolve(local) !== ws) {
        migrateWorkspace(ws, local);
        if (!workspaceEnv) config.workspace = local;
        applyDiskMutation({ workspace: local });
      }
    }
  }

  // A workspace no write zone may have (unsafeWorkspaceReason) is ignored, not
  // honored: otherwise one settings write and a restart widen the agent's
  // write zone to the whole profile or the engine. The default takes its
  // place, and nothing is moved out of the refused folder.
  const refused = unsafeWorkspaceReason(resolve(config.workspace));
  if (refused) {
    const fallback = defaultWorkspace();
    logger.warn(`[config] ignoring workspace ${config.workspace}: ${refused}. Using ${fallback} instead.`);
    config.workspace = fallback;
    if (!workspaceEnv) applyDiskMutation({ workspace: fallback });
  }

  // Agent paths and the static file server resolve through config.workspace;
  // <cwd>/workspace is what a person (or a cwd-relative script) opens in the
  // install folder. They MUST be the same directory or files land where
  // nothing finds them. When the workspace was relocated off the cwd, bridge
  // the two with a junction so every reader and writer converges on one
  // physical directory.
  if (allowWorkspaceMutation) ensureWorkspaceLink(config.workspace);
}

/**
 * Read config.json into a validated config. Only the app's start passes
 * `settleWorkspace`: it may move the workspace, relink it and record the new
 * place. A reload in the running app, or a script that imports this code, would
 * do that to a folder in use (2027-01-01).
 */
export function loadConfig({ settleWorkspace = false } = {}): LAXConfig {
  const configPath = getConfigPath();
  let diskRaw: Record<string, unknown> = {};
  let raw: Record<string, unknown> = {};
  let diskDirty = false;

  const applyDiskMutation = (updates: Record<string, unknown>): void => {
    Object.assign(diskRaw, updates);
    diskDirty = true;
  };
  const deleteDiskKeys = (...keys: string[]): void => {
    for (const key of keys) delete diskRaw[key];
    diskDirty = true;
  };

  if (existsSync(configPath)) {
    try {
      diskRaw = JSON.parse(readFileSync(configPath, "utf-8"));
      raw = { ...diskRaw };
    } catch {
      logger.warn(`[config] Failed to parse ${configPath}, using defaults`);
    }
  }

  // Environment variable overrides. openaiApiKey is read as an OpenAI key by
  // every consumer; an XAI_API_KEY copied into it was sent to OpenAI. xAI
  // resolves XAI_API_KEY itself (auth/auth-provider.ts).
  if (process.env.OPENAI_API_KEY) raw.openaiApiKey = process.env.OPENAI_API_KEY;
  const portEnv = process.env.LAX_PORT;
  if (portEnv) raw.port = parseInt(portEnv, 10);
  const authTokenEnv = process.env[AUTH_TOKEN_ENV];
  if (authTokenEnv) raw.authToken = authTokenEnv;
  const workspaceEnv = process.env.LAX_WORKSPACE;
  if (workspaceEnv) raw.workspace = workspaceEnv;
  const modelEnv = process.env.LAX_MODEL;
  if (modelEnv) raw.model = modelEnv;

  // Service URL overrides
  const ollamaEnv = process.env[OLLAMA_URL_ENV];
  if (ollamaEnv) raw.ollamaUrl = ollamaEnv;
  const ollamaCloudEnv = process.env.LAX_OLLAMA_CLOUD_URL;
  if (ollamaCloudEnv) raw.ollamaCloudUrl = ollamaCloudEnv;
  const sdEnv = process.env.LAX_SD_SERVER_URL;
  if (sdEnv) raw.sdServerUrl = sdEnv;
  const videoEnv = process.env.LAX_VIDEO_SERVER_URL;
  if (videoEnv) raw.videoServerUrl = videoEnv;

  // Limit/timeout overrides
  const agentTimeoutEnv = process.env.LAX_AGENT_TIMEOUT_MS;
  if (agentTimeoutEnv) raw.agentTimeoutMs = parseInt(agentTimeoutEnv, 10);
  const maxUploadEnv = process.env.LAX_MAX_UPLOAD_BYTES;
  if (maxUploadEnv) raw.maxUploadBytes = parseInt(maxUploadEnv, 10);
  const rateLimitEnv = process.env.LAX_RATE_LIMIT_MAX;
  if (rateLimitEnv) raw.rateLimitMax = parseInt(rateLimitEnv, 10);

  // Environment variable for profile override
  const profileEnv = process.env.LAX_PROFILE;
  if (profileEnv) raw.profile = profileEnv;

  // A field this binary can't parse degrades to this binary's default for
  // that field — it must never kill boot. Live failure (2026-07-22): the dev
  // server (newer schema) wrote browserMode:"in-app" into the shared
  // ~/.lax/config.json; the installed app (older schema without that enum
  // value) then died on an uncaught ZodError at every boot — three rapid
  // crashes and the desktop shell showed its "broken build" recovery screen.
  // Any mixed-version pair sharing one data-dir reproduces this unless
  // invalid fields are dropped per-field: a newer writer must never brick an
  // older reader. The on-disk value is deliberately left untouched so the
  // newer binary keeps it.
  let config: ReturnType<typeof configSchema.parse>;
  const strict = configSchema.safeParse(raw);
  if (strict.success) {
    config = strict.data;
  } else {
    const badKeys = [...new Set(strict.error.issues.map((i) => String(i.path[0] ?? "")))].filter(Boolean);
    const salvaged = { ...raw };
    for (const key of badKeys) delete salvaged[key];
    config = configSchema.parse(salvaged);
    logger.warn(
      `[config] ignoring invalid config field(s) ${badKeys.join(", ")} in ${configPath} ` +
      `(likely written by a newer app version) — running with defaults for them`,
    );
  }

  // Floor the per-message iteration cap. Clamp — not schema-reject — so legacy
  // config.json files with the old tiny caps (Settings default was 25) still
  // parse and boot; they just run with the modern floor. Every raw
  // config.maxIterations reader (resolve-provider fallback, handler-events,
  // autopilot) inherits this.
  if (config.maxIterations < MIN_MAX_ITERATIONS) config.maxIterations = MIN_MAX_ITERATIONS;

  // Apply profile defaults for any fields the user hasn't explicitly set
  const profileDefaults = PROFILE_DEFAULTS[config.profile];
  if (!raw.toolApproval) config.toolApproval = profileDefaults.toolApproval;
  if (!raw.retentionDays) config.retentionDays = profileDefaults.retentionDays;
  if (!raw.logLevel) config.logLevel = profileDefaults.logLevel;

  // One-time upgrade to the kernel-guarded bash default. "host" was the old
  // default; move installs still on it to "guarded" (credential dirs kernel-
  // denied at the syscall, network + ~/.config kept) exactly once. The marker
  // means a user who later picks "host" deliberately is respected and not
  // re-flipped on the next boot. Mirrors the legacy-workspace migration below.
  if (!diskRaw.sandboxModeMigrated) {
    const updates: Record<string, unknown> = { sandboxModeMigrated: true };
    if (diskRaw.sandboxMode === undefined || diskRaw.sandboxMode === "host") {
      config.sandboxMode = "guarded";
      updates.sandboxMode = "guarded";
    }
    config.sandboxModeMigrated = true;
    applyDiskMutation(updates);
  }

  // Backfill the canonical mode only when NONE is saved. An explicit
  // browserMode already on disk is honored verbatim (this block never runs for
  // it), so a user who deliberately picked isolated/continuity/advanced-shared
  // is never silently flipped to the new in-app default. For a config with no
  // browserMode: a false saved after the earlier per-session migration is a
  // genuine past shared choice and is preserved as advanced-shared; everyone
  // else (fresh install, or an unmarked legacy false) adopts the current
  // default — in-app, the embedded co-drivable browser (which falls back to
  // isolated CDP semantics when there is no desktop window/bridge).
  if (diskRaw.browserMode === undefined) {
    config.browserMode = diskRaw.browserPerSessionContext === false
      && diskRaw.browserPerSessionContextMigrated === true
      ? "advanced-shared"
      : "in-app";
    applyDiskMutation({ browserMode: config.browserMode });
  }
  if ("browserPerSessionContext" in diskRaw || "browserPerSessionContextMigrated" in diskRaw) {
    deleteDiskKeys("browserPerSessionContext", "browserPerSessionContextMigrated");
  }

  if (settleWorkspace) settleWorkspaceLocation(config, diskRaw, workspaceEnv, applyDiskMutation);
  else readWorkspaceLocation(config);

  // Inject actual app URL into system prompt (works with any port)
  const appUrl = `http://127.0.0.1:${config.port}`;
  config.systemPrompt = config.systemPrompt.replace(/\{\{APP_URL\}\}/g, appUrl);

  // Auto-generate auth token if missing
  if (!config.authToken) {
    config.authToken = generateAuthToken();
    applyDiskMutation({ authToken: config.authToken });
    logger.info("[config] Generated new auth token (see ~/.lax/config.json)");
  }
  // The operator credential is a known secret: every tool result masks it and
  // every egress scan refuses it. config.json sits in the data dir the agent
  // may read, and a token the model has seen opens every route the agent role
  // is denied. Held, not seen: it may go in no file either, and the user having
  // typed it once does not free it for a command line.
  registerRedactedSecretValue(config.authToken, appSecretSource("operator-token"));

  if (diskDirty) writeConfigFile(diskRaw);

  return config;
}

function writeConfigFile(config: object, configPath = getConfigPath()): void {
  // The canonical writer gives every process a private temp file and handles
  // transient destination contention without exposing partial JSON to readers.
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2), { encoding: "utf-8", mode: 0o600 });
}

export function saveConfig(config: LAXConfig): void {
  // config.json has more than one writer: the desktop shell owns keys the
  // server's LAXConfig doesn't know about (e.g. projectRoot, which decides
  // where the shell loads code from). Serializing only the runtime object
  // would silently drop those on every settings save, so merge over the
  // on-disk JSON — unknown keys survive, server-known keys take the runtime
  // value. Migrations that must REMOVE a key go through deleteDiskKeys in
  // loadConfig, not here. The workspace on disk also stays: it is where the
  // next start moves to, and the running config holds where this one works.
  const onDisk = readConfigFile(getConfigPath());
  writeConfigFile({ ...onDisk, ...config, ...(onDisk.workspace === undefined ? {} : { workspace: onDisk.workspace }) });
}

/**
 * Set keys in config.json itself and leave every other key as it is on disk.
 * For what the running config must not carry yet (the port and the workspace
 * location, read once at boot) and for migrations; a live setting goes through
 * applySettings (settings-apply.ts). Written private, like every config write.
 */
export function patchConfigFile(patch: Record<string, unknown>, configPath = getConfigPath()): void {
  writeConfigFile({ ...readConfigFile(configPath), ...patch }, configPath);
}

export function getAuthPath(): string {
  return join(getConfigDir(), "auth.json");
}

// Where web/mobile attachments land (~/.lax/uploads). The HTTP upload route and
// the chat request pipeline both write here; resolveAgentPath maps a
// "/uploads/<file>" reference back to this dir so file tools can open them.
export function uploadsDir(): string {
  return join(getLaxDir(), "uploads");
}

// ── Runtime config store ──
// Set once at startup, readable from any module without threading config through every call.

let _runtimeConfig: LAXConfig | null = null;

export function setRuntimeConfig(config: LAXConfig): void {
  _runtimeConfig = config;
}

/**
 * Hot reload: the freshly loaded config replaces the live one IN PLACE. Boot
 * hands this object to the server context (`ctx.config`), the request
 * handler, and closures set up once (voice, agent origin); swapping in a new
 * object left all of them reading the boot-time values while only
 * getRuntimeConfig() callers saw the reload.
 */
export function reloadRuntimeConfig(next: LAXConfig): void {
  const live = _runtimeConfig as unknown as Record<string, unknown> | null;
  if (!live) { _runtimeConfig = next; return; }
  for (const key of Object.keys(live)) if (!(key in next)) delete live[key];
  Object.assign(live, next);
}

export function getRuntimeConfig(): LAXConfig {
  if (!_runtimeConfig) {
    // Fallback: load from disk (should only happen in tests or edge cases)
    _runtimeConfig = loadConfig();
  }
  return _runtimeConfig;
}

// Canonical workspace-root resolver — the single source of truth for where the
// agent's files live (~/Documents/Local Agent X/workspace in the packaged app).
// App builds, app discovery, and the static file server MUST resolve through
// this, NOT cwd-relative resolve("workspace"), which only lands in the right
// place when the cwd↔workspace junction happens to be intact. Generated apps
// and media write here and the server serves from here, so they always agree
// regardless of which directory the process was launched from.
export function workspaceRoot(): string {
  return resolve(getRuntimeConfig().workspace);
}

// Resolve a path inside the workspace, preserving its internal structure
// (e.g. workspacePath("apps", name) → <workspace>/apps/<name>). Never flattens.
export function workspacePath(...segments: string[]): string {
  return resolve(workspaceRoot(), ...segments);
}
