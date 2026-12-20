// The zod schema for config.json — moved out of config.ts (same split pattern
// as config-profiles.ts). Owns every field's shape, bounds, and default;
// config.ts owns load/save/migrate.
import { z } from "zod";
import { loadSystemPrompt } from "./config-loader.js";
import { REQUEST_TIME_LIMIT_MAX_MINUTES } from "./types/lax-config.js";

// System prompt is loaded from config/system-prompt.md when a config is
// parsed without one — not at import, so importing the schema reads nothing.
// Falls back to a minimal prompt if the file is missing.
const defaultSystemPrompt = () =>
  loadSystemPrompt() || "You are a personal AI companion running inside Local Agent X. Use your tools to help the user.";

/** Where a local Ollama listens unless config.json or LAX_OLLAMA_URL says otherwise. */
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

export const configSchema = z.object({
  port: z.number().int().min(1).max(65535).default(7007),
  authToken: z.string().default(""),
  workspace: z.string().min(1).default("./workspace"),
  openaiApiKey: z.string().optional(),
  model: z.string().default("grok-4.5"),
  maxIterations: z.number().int().min(1).max(300).default(160),
  temperature: z.number().min(0).max(2).default(0.7),
  /** How long one chat request may run before it stops and asks the user to
   *  say "continue", in minutes; 0 = no limit. Read per turn by
   *  canonical-loop/chat-runner/create-op.ts. The ceiling keeps the deadline
   *  inside what a Node timer can hold. */
  requestTimeLimitMinutes: z.number().int().min(0).max(REQUEST_TIME_LIMIT_MAX_MINUTES).default(120),
  /** Max chat turns the canonical-loop runs at once across all sessions
   *  (interactive lane cap). Each session still serializes its own turns via
   *  the inject queue; this only governs cross-session parallelism. */
  maxInteractiveSessions: z.number().int().min(1).max(20).default(10),
  /** Max sub-agents (agent_spawn) running concurrently — the `agent` lane
   *  cap. Each is a full agent loop + provider stream + tool subprocesses, so
   *  the heavy local cost scales with this. User-tunable from Settings. */
  maxSubAgents: z.number().int().min(1).max(20).default(5),
  /** GLOBAL stampede ceiling on total in-flight workers across ALL lanes
   *  (scheduler.ts pumpScheduler) — caps the ~19 sum-of-per-lane-caps down to
   *  12. Sits ABOVE the per-lane maxes (interactive 10, agent 5) so normal
   *  per-lane usage is NOT throttled — it only bounds a runaway fan-out. The
   *  "start fan-out at 4" policy is enforced later on the fan-out launcher, not
   *  here. Intended production default is cores−2 auto-scaling (a follow-up). */
  maxConcurrentAgents: z.number().int().min(1).max(12).default(12),
  /** Max auto-build chunks built in PARALLEL within a single orchestration
   *  (S3). Default 1 = the serial per-chunk loop, byte-identical to pre-S3
   *  behaviour. When >1, disjoint chunks in a conflict-graph wave build
   *  concurrently in isolated git worktrees and merge back STRICTLY SERIALLY.
   *  Clamped to [1,12]; 12 = agency MAX_CONCURRENT_WORKTREES, and the
   *  scheduler's agent-lane cap throttles the underlying workers further. */
  maxConcurrentChunks: z.number().int().min(1).max(12).default(1),
  systemPrompt: z.string().default(defaultSystemPrompt),
  profile: z.enum(["home", "dev", "enterprise"]).default("home"),
  toolApproval: z.enum(["auto", "confirm-risky", "confirm-all"]).default("auto"),
  /** Whether a finished chat turn is reviewed in the background for a
   *  reusable procedure. */
  skillReviewEnabled: z.boolean().default(true),
  /** Whether a tool call that keeps failing the same way across chats is
   *  reviewed in the background for a lesson. Off stops new lessons only: the
   *  count of recurring problems and lessons already kept are untouched. */
  failureReviewEnabled: z.boolean().default(true),
  /** Whether new mail is read in the background every ~15 minutes and the
   *  important messages raised in the inbox (and on the phone). On by default;
   *  it does nothing until an email account is set up. */
  mailWatchEnabled: z.boolean().default(true),
  /** Mail triage runs on a model on this machine only; off = the chat model. */
  mailWatchLocalOnly: z.boolean().default(false),
  /** Phone alerts wait between quietHoursStart and quietHoursEnd (local time,
   *  "HH:MM"), then arrive together; travel changes still come through. */
  quietHoursEnabled: z.boolean().default(true),
  quietHoursStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("22:00"),
  quietHoursEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("07:00"),
  /** Whether the mail watcher also reads sent mail for promises and
   *  questions, and raises replies owed and awaited. On by default. */
  followUpsEnabled: z.boolean().default(true),
  /** Whether flights on the user's calendars are looked up near departure
   *  (web search) and changes raised. On by default. */
  travelWatchEnabled: z.boolean().default(true),
  /** Minutes before a commitment on any calendar that a reminder is posted
   *  (and rings the phone); 0 turns reminders off. */
  remindBeforeMinutes: z.number().int().min(0).max(24 * 60).default(30),
  retentionDays: z.number().int().min(7).max(365).default(90),
  logLevel: z.enum(["basic", "detailed", "full-audit"]).default("basic"),
  /** Bash sandbox mode. "guarded" (default, macOS/Linux) runs bash under a
   *  kernel cage that denies reads/writes of credential dirs (~/.ssh, ~/.aws, …)
   *  at the syscall — backstopping the command parser's $VAR/$(...) blind spot —
   *  while keeping network and ~/.config so npm/git/gh keep working; falls back
   *  to "host" where no kernel backend exists. "host" runs commands directly on
   *  the host OS with no kernel cage (full functionality, parser-only guard).
   *  "docker" runs commands inside a network-isolated Alpine container — opt-in
   *  for paranoid setups; breaks host-OS commands and network access. "seatbelt"
   *  (macOS) / "bwrap" (Linux) are the STRICT kernel cage — same credential deny
   *  PLUS all-network deny and ~/.config deny. Settings exposes guarded/host/
   *  docker; select these strict native modes through env or config. */
  sandboxMode: z.enum(["host", "guarded", "docker", "seatbelt", "bwrap"]).default("guarded"),
  /** One-time marker: the "host"→"guarded" default upgrade has run. Lets the
   *  migration upgrade installs still on the OLD "host" default exactly once,
   *  without re-flipping a user who later picks "host" deliberately. */
  sandboxModeMigrated: z.boolean().default(false),

  /** Whole-server kernel confinement (phase B). When true, the entry point
   *  re-execs the ENTIRE server under seatbelt (macOS) / bwrap (Linux):
   *  network stays allowed but sensitive home dirs (~/.ssh, ~/.aws, …) become
   *  kernel-unreadable and persistence vectors unwritable for the server AND
   *  every child it spawns. Off by default; a boot-failure escape hatch falls
   *  back to unconfined after 2 confined boots that never reach listening
   *  (see sandbox/server-confine.ts). Env override: LAX_SERVER_SANDBOX=1/0. */
  serverSandbox: z.boolean().default(false),

  // AriKernel kill-switch posture. true = if the kernel fails to start
  // or evaluate, BLOCK the tool call (and refuse to boot the server on
  // a hard wiring failure). false = fail-open through the kernel layer
  // (other defense layers — session policy, SecurityLayer, default
  // rules, threat engine — still defend). Defaults to true everywhere
  // so the deepest gate is load-bearing on fresh installs. Override
  // with LAX_ARI_REQUIRED=false ONLY for emergency debugging when the
  // kernel is wedged.
  ariRequired: z.boolean().default(true),

  // Service URLs
  ollamaUrl: z.string().default(DEFAULT_OLLAMA_URL),
  /** Ollama Cloud (Turbo) endpoint. When set + OLLAMA_CLOUD_API_KEY secret
   *  is present, the Ollama provider lists cloud models alongside local
   *  ones in the picker and routes per-model. Empty disables cloud. */
  ollamaCloudUrl: z.string().default("https://ollama.com"),
  sdServerUrl: z.string().default("http://127.0.0.1:7860"),
  videoServerUrl: z.string().default("http://127.0.0.1:7861"),

  // Explicit browser identity posture. The agent always uses a dedicated
  // profile and never touches the user's normal browser profile. Default is
  // in-app: the embedded, co-drivable WebContentsView browser (Waves 0-3).
  // When the run has no desktop window/bridge (headless, CI, soak), in-app
  // falls back to the CDP BrowserManager with isolated (ephemeral-per-session)
  // semantics — see runtime.acquireSessionContext.
  // Continuity persists one dedicated agent identity across sessions; isolated
  // (fresh disposable context) is a per-task opt-in for untrusted or
  // privacy-sensitive work; advanced-shared is the explicit high-risk mode.
  browserMode: z.enum(["isolated", "continuity", "advanced-shared", "in-app"]).default("in-app"),

  // Limits & timeouts
  browserIdleTimeoutMs: z.number().int().min(60000).default(600000),
  rateLimitMax: z.number().int().min(1).default(120),
  rateLimitRefillPerSec: z.number().int().min(1).default(10),
  maxRequestBodyBytes: z.number().int().min(1).default(10485760),
  maxUploadBytes: z.number().int().min(1).default(104857600),
  maxAudioBytes: z.number().int().min(1).default(26214400),
  authMaxFailures: z.number().int().min(1).default(20),
  authLockoutMs: z.number().int().min(1000).default(60000),
  // No longer a kill: a spawned agent runs until done and is stopped by its
  // progress (canonical-loop/work-check-in.ts), not by a clock. Kept so an
  // existing config.json still parses.
  agentTimeoutMs: z.number().int().min(10000).default(300000),
  maxCachedSessions: z.number().int().min(1).default(200),
  // "sovits" was a valid engine until the GPT-SoVITS tier was removed
  // (2026-07); configs that still carry it coerce to "auto" instead of
  // failing the whole config parse.
  bridgeVoicePreference: z.preprocess(
    v => (v === "sovits" ? "auto" : v),
    z.enum(["auto", "voxcpm", "chatterbox", "lite", "xai"]).default("auto"),
  ),

  /** Category-level kill-switches behind the Tool Policy toggles in
   *  Settings → Security. Default-on so the out-of-box agent has full
   *  capability; flipping off blocks every tool in the category at
   *  pre-dispatch with a clear "category disabled" reason. Sits OVER the
   *  granular tool-policy rule engine — these are user-friendly surface-
   *  area toggles, not replacements for per-rule allow/deny logic. */
  enableShell: z.boolean().default(true),
  enableHttp: z.boolean().default(true),
  enableBrowser: z.boolean().default(true),
  // Computer control (mouse/keyboard via the `computer` tool) is the one
  // category that defaults OFF — it can drive the whole machine, so it's an
  // explicit opt-in (Settings → Security), gated further by the OS permission.
  enableComputerControl: z.boolean().default(false),
  // Handler mode asks on the orb before a step that sends, buys or deletes
  // (drive-mode/confirm.ts). On by default; off, the spoken command is the yes.
  handlerAsksFirst: z.boolean().default(true),
  // Supervised browser mode. DEFAULT OFF: the in-app browser is autonomous by
  // default, so browser.evaluate runs without a prompt. Turning this ON is the
  // opt-in that restores confirm-on-evaluate — except on the general trusted-
  // origin allowlist (src/browser/trusted-origins.ts), where automations that
  // drive social/composer sites stay unattended. Nobody turns autonomy on;
  // supervision is the switch.
  supervisedBrowser: z.boolean().default(false),
  // Sensitive-page read ladder (src/browser/sensitive-pages.ts), strictest →
  // most open. Default "ask": secret-bearing pages (password managers,
  // account recovery, key material) need the user's approval to be read —
  // a prompt beats guarded's silent withholding for non-technical users, and
  // autonomous runs (no approval channel) stay hard-blocked, safe-by-default.
  browserSecrecy: z.enum(["lockdown", "guarded", "ask", "open"]).default("ask"),
  // UI event bus: lets user-interface activity (in-app browser navigation,
  // page titles — hosts/paths only, values and credentials are redacted at
  // the store) surface as a short digest in the agent's context. Default ON —
  // deliberate product decision: browser-only events, redaction enforced in
  // src/orchestrator/ui-event-store.ts, visible opt-out in Settings → Security.
  enableUiEventBus: z.boolean().default(true),
  // Remote control from a paired phone over the live screen. Separate switch from
  // enableComputerControl (that gates the AGENT) — this gates the human operator
  // driving from mobile. Same risk profile: DEFAULT OFF, also needs the OS grant.
  enableRemoteControl: z.boolean().default(false),
  localOnlyMode: z.boolean().default(false),
  // Deliverable verification: when a task builds a deliverable from external
  // data (a report, spreadsheet, chart), an independent background model run
  // re-checks the result against its sources before hand-off. Default ON —
  // quality-over-cost product decision; each firing costs one background
  // model run. Consulted live by the verification trigger, so flipping it
  // off skips the pass with no restart.
  verifyDeliverables: z.boolean().default(true),
  workerCodeReview: z.boolean().default(true),
  // Regression-audit completion gate's optional second-provider audit target.
  // Empty (default) = same-model fresh-context audit. Set to route the diff
  // audit to a genuinely different, already-credentialed provider instead.
  // Consulted live by resolve-regression-audit-provider.ts.
  regressionAuditProvider: z.string().default(""),
  regressionAuditModel: z.string().default(""),

  /** USD spend ceilings on REAL per-call API spend — ON by default ($15 per
   *  session, $75 per day) so a runaway op on a per-token API key is bounded
   *  by money, not by an arbitrary turn count. Two enforcement points read
   *  them live: the spend-cap rule pack denies every further tool call once
   *  the matching billable spend reaches the budget, and the canonical-loop
   *  checkpoint predicate (checkpoint-stop.ts) ends the op at its next
   *  iteration checkpoint. dailyBudgetUsd is measured against today's spend,
   *  sessionBudgetUsd against the active session's. 0 = disabled — a user
   *  who explicitly sets 0 opts out. Flat-rate subscription (Claude CLI /
   *  SuperGrok / ChatGPT) usage is shadow cost, never billed, never capped.
   *  Not security kill-switches, so they're user-flippable in interactive
   *  sessions (not protected). */
  dailyBudgetUsd: z.number().min(0).default(75),
  sessionBudgetUsd: z.number().min(0).default(15),
  /** Per-model daily USD caps on real per-call API spend, keyed by model id.
   *  A model over its cap is blocked for the rest of the day. Subscription
   *  (flat-rate) models are never billable, so they're never capped here. */
  modelDailyBudgetsUsd: z.record(z.string(), z.number().min(0)).default({}),
});
