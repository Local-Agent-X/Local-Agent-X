// Config-domain types (LAXConfig + deployment profiles) — split out of
// ../types.ts, same pattern as server-events.ts. Re-exported from ../types.ts
// so existing `from "...types.js"` imports are unchanged.
import type { SandboxMode } from "../sandbox/types.js";

// ── Deployment Profile Types ──

export type DeploymentProfile = "home" | "dev" | "enterprise";
export type BrowserMode = "isolated" | "continuity" | "advanced-shared" | "in-app";

/** Sensitive-page read ladder for the agent browser, ordered strictest →
 *  most open. See src/browser/sensitive-pages.ts for the level semantics. */
export type BrowserSecrecy = "lockdown" | "guarded" | "ask" | "open";

export interface ProfileDefaults {
  sandboxMode: SandboxMode;
  toolApproval: "auto" | "confirm-risky" | "confirm-all";
  retentionDays: number;
  networkExposure: "localhost" | "lan" | "public";
  logLevel: "basic" | "detailed" | "full-audit";
}

// ── Config Types ──

/** Floor for the user-tunable per-message iteration cap. Legacy installs saved
 *  tiny caps (the old Settings input defaulted to 25 with max=100), which cut
 *  long agentic runs off mid-task. Loaders CLAMP up to this instead of
 *  rejecting, so old config/settings files still boot; the Settings route
 *  refuses new writes below it. Purpose-specific internal budgets (voice,
 *  background jobs, sub-agent ops) are deliberately NOT floored. */
export const MIN_MAX_ITERATIONS = 120;

/** Longest per-request time limit the Settings field accepts, in minutes. A
 *  Node timer fires at once past 2^31 ms (about 24.8 days), so the cap stays
 *  under that: 20 days. 0 is the way to say "no limit". */
export const REQUEST_TIME_LIMIT_MAX_MINUTES = 28_800;

export interface LAXConfig {
  port: number;
  authToken: string;
  workspace: string;
  openaiApiKey?: string;
  model: string;
  maxIterations: number;
  temperature: number;
  /** Minutes one chat request may run before it stops for "continue"; 0 = no limit. */
  requestTimeLimitMinutes: number;
  /** Interactive lane concurrency cap — how many chat turns run at once
   *  across all sessions. See scheduler.ts laneCap(). */
  maxInteractiveSessions: number;
  /** Agent lane concurrency cap — how many sub-agents run at once. See scheduler.ts laneCap(). */
  maxSubAgents: number;
  /** Global stampede ceiling on in-flight workers across ALL lanes (default 12). See scheduler pumpScheduler(). */
  maxConcurrentAgents: number;
  /** Max auto-build chunks built in parallel per orchestration; default 1 = serial. See config.ts + loop/parallel-waves.ts. */
  maxConcurrentChunks: number;
  systemPrompt: string;
  profile: DeploymentProfile;
  toolApproval: "auto" | "confirm-risky" | "confirm-all";
  /** Whether finished chat turns are reviewed in the background for reusable procedures. */
  skillReviewEnabled: boolean;
  /** Whether a tool call that keeps failing the same way across chats is reviewed in the background for a lesson. */
  failureReviewEnabled: boolean;
  /** Whether new mail is triaged in the background and important mail raised in the inbox. */
  mailWatchEnabled: boolean;
  /** Mail triage on a local model only (never the cloud chat model). */
  mailWatchLocalOnly: boolean;
  /** Whether phone alerts are held during quiet hours. */
  quietHoursEnabled: boolean;
  /** Quiet hours, local time "HH:MM". */
  quietHoursStart: string;
  quietHoursEnd: string;
  /** Whether sent mail is read for promises and replies owed/awaited are raised. */
  followUpsEnabled: boolean;
  /** Whether flights are looked up near departure and changes raised. */
  travelWatchEnabled: boolean;
  /** Minutes before a commitment that a reminder is posted; 0 = off. */
  remindBeforeMinutes: number;
  retentionDays: number;
  logLevel: "basic" | "detailed" | "full-audit";
  sandboxMode: SandboxMode;
  /** Whole-server kernel confinement (seatbelt/bwrap re-exec at boot).
   *  Off by default; see sandbox/server-confine.ts. */
  serverSandbox: boolean;
  ariRequired?: boolean;

  // ── Externalized service URLs ──
  ollamaUrl: string;
  /** Ollama Cloud (Turbo) endpoint. Empty disables cloud routing. Pairs
   *  with the OLLAMA_CLOUD_API_KEY secret to merge cloud models into the
   *  Ollama provider's picker and route per-model at chat dispatch. */
  ollamaCloudUrl: string;
  sdServerUrl: string;
  videoServerUrl: string;

  /** Browser identity posture. In-app (default) is the embedded co-drivable
   *  WebContentsView browser, falling back to isolated CDP semantics when there
   *  is no desktop window/bridge. Isolated is ephemeral per session; continuity
   *  persists one dedicated agent identity with single-session ownership;
   *  advanced-shared explicitly shares one live context across sessions. */
  browserMode: BrowserMode;

  /** Opt-in native (CDP) driving of the IN-APP browser. DEFAULT OFF, and the
   *  default is load-bearing: enabling it makes the desktop shell open a
   *  loopback remote-debugging port at launch, and Chromium then marks EVERY
   *  page in the app automation-controlled (navigator.webdriver === true) for
   *  the whole session. Human-verification challenges (Cloudflare Turnstile and
   *  peers) read that bit and re-issue forever, so the user can never pass one —
   *  verified by controlled experiment: the port switch alone flips webdriver
   *  true, and CDP's Emulation.setAutomationOverride cannot clear it. With it
   *  off, the agent drives the in-app browser through the legacy bridge instead
   *  (lower fidelity: no CDP response-body capture). Read pre-ready from
   *  ~/.lax/config.json, so a change needs a full app relaunch. */
  browserNativeDriving?: boolean;

  // ── Externalized limits & timeouts ──
  browserIdleTimeoutMs: number;
  rateLimitMax: number;
  rateLimitRefillPerSec: number;
  maxRequestBodyBytes: number;
  maxUploadBytes: number;
  maxAudioBytes: number;
  authMaxFailures: number;
  authLockoutMs: number;
  agentTimeoutMs: number;
  maxCachedSessions: number;

  /** When true (default), voice mode exposes the `voice_visual` tool to
   *  the LLM so it can morph the particle sphere into emojis/text/shapes/
   *  moods during emotionally significant moments. Off = strict no-tools
   *  voice mode (existing behavior). Hot-reloads via the config watcher. */
  voice_visuals_enabled?: boolean;

  /** Preferred voice engine for Telegram/WhatsApp bridge replies. The bridge
   *  TTS chain tries the preferred engine first, then falls back through the
   *  others so a missing/unhealthy preference doesn't silence the bridge.
   *  - "auto"       — voxcpm clone first, then chatterbox, then lite kokoro
   *  - "voxcpm"     — primary zero-shot clone engine (best quality)
   *  - "chatterbox" — backup zero-shot clone engine
   *  - "lite"       — built-in kokoro voice (fastest, no clone needed)
   *  - "xai"        — xAI Grok TTS via SuperGrok / X Premium+ OAuth (remote,
   *                   slower than local sidecars, included with subscription) */
  bridgeVoicePreference?: "auto" | "voxcpm" | "chatterbox" | "lite" | "xai";

  /** Category-level tool toggles surfaced as the Tool Policy switches in
   *  Settings → Security. Default-on. When false, every tool in the
   *  category is blocked at pre-dispatch with stage "tool-policy". These
   *  are the simple per-user kill-switches that sit OVER the granular
   *  tool-policy rule engine — separate from per-tool rules so the user
   *  can disable an entire surface area without learning the rule DSL. */
  enableShell: boolean;
  enableHttp: boolean;
  enableBrowser: boolean;
  /** Computer-control kill-switch (mouse/keyboard via the `computer` tool).
   *  DEFAULT OFF — high-risk opt-in. When false, every `computer` call is
   *  blocked at pre-dispatch. The panic hotkey flips this off. */
  enableComputerControl: boolean;
  /** Handler mode asks on the orb, and a spoken "yes" answers, before a step
   *  that sends, buys or deletes (drive-mode/confirm.ts). DEFAULT ON; off,
   *  the user's spoken command is the approval for those steps too. */
  handlerAsksFirst: boolean;
  /** Supervised browser mode. DEFAULT OFF — the in-app browser is autonomous
   *  by default. When true, restores confirm-on-`browser.evaluate` for pages
   *  whose origin is NOT on the general trusted-origin allowlist (see
   *  src/browser/trusted-origins.ts). Supervision is the opt-in; nobody has to
   *  turn autonomy ON. */
  supervisedBrowser: boolean;
  /** Sensitive-page read ladder (default "ask"). lockdown withholds ALL
   *  sensitive pages (administration/financial included); guarded silently
   *  withholds secret-bearing pages only; ask prompts for approval before
   *  revealing a secret-bearing page; open reads everything, with a one-time
   *  per-session warning when a cloud model would receive the contents.
   *  Mutations on sensitive pages stay approval-gated below open. */
  browserSecrecy: BrowserSecrecy;
  /** UI activity context. When true (default), redacted UI events (browser
   *  navigation, tab activity) are buffered per session and distilled into a
   *  short digest signal in the agent's turn context. Never records field
   *  values — see src/orchestrator/ui-event-store.ts redaction law. */
  enableUiEventBus: boolean;
  /** Remote-control kill-switch (phone driving mouse/keyboard over the live
   *  screen). DEFAULT OFF — high-risk opt-in, separate from the agent's
   *  enableComputerControl. When false, the live-screen session drops every
   *  rtc_input. The panic hotkey flips this off too. */
  enableRemoteControl: boolean;
  /** User-controlled strict privacy posture. When enabled, every server-side
   * egress surface is limited to loopback and provider routing is local-only. */
  localOnlyMode: boolean;
  /** Deliverable verification pass. When true (default), a task that builds a
   *  deliverable from external data gets an independent verification pass — a
   *  background model run that re-checks the result against its sources
   *  before hand-off. Costs one background model run each time it fires.
   *  Not a security kill-switch; user-flippable. */
  verifyDeliverables: boolean;
  workerCodeReview: boolean;
  /** Optional second-provider audit target for the regression-audit completion
   *  gate (a fresh-eyes pass over every code change, checking for breakage in
   *  untouched files, unfiltered sensitive data, masked errors, weakened
   *  tests). Empty (default) = same model, fresh context. Set to route that
   *  one gate to a different, already-credentialed provider instead. */
  regressionAuditProvider: string;
  /** Model name within regressionAuditProvider. Empty = that provider's default. */
  regressionAuditModel: string;

  /** Opt-in daily USD spend cap. 0 (default) = disabled. When > 0, the
   *  spend-cap pack blocks every tool call once today's total cost reaches
   *  this budget. Not a security kill-switch; user-flippable. */
  dailyBudgetUsd: number;
  /** Opt-in per-session USD spend cap. 0 (default) = disabled. When > 0, the
   *  spend-cap pack blocks every tool call once the active session's cost
   *  reaches this budget. Not a security kill-switch; user-flippable. */
  sessionBudgetUsd: number;
  /** Per-model daily USD caps on real per-call API spend, keyed by model id.
   *  Subscription (flat-rate) models are never billable, so never capped. */
  modelDailyBudgetsUsd: Record<string, number>;
}
