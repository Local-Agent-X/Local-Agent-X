import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, readBody } from "../../server-utils.js";
import { getToolStats, getToolSuccessRate, getRecentFailures } from "../../tool-tracker.js";
import { getProviderHealthStatus } from "../../model-fallback.js";
import { getThreatDashboard } from "../../threat/threat-dashboard.js";

/** The Windows cage as Settings → Security shows it: installed, its fence
 *  proof, and the sandbox user's grants (a failed grant refuses every caged
 *  command while the cage still reads as proven). */
async function windowsCageView(): Promise<Record<string, unknown>> {
  const { winCageStatus, winCageProofView } = await import("../../sandbox/win-cage.js");
  const { winCageInstallView } = await import("../../sandbox/win-cage-install.js");
  const { winCageGrantView } = await import("../../sandbox/index.js");
  const status = winCageStatus();
  return { ...status, ...await winCageInstallView(status), ...winCageProofView(), ...winCageGrantView() };
}

const handleAutonomyProfile: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== "/api/autonomy/profile") return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const { AGENT_IN_COMMAND, loadProfileName, saveProfileName } = await import("../../autonomy/profile-store.js");
  const { PROFILE_NAMES, isProfileName } = await import("../../autonomy/profiles.js");
  if (method === "GET") {
    json(200, { profile: loadProfileName(), available: [...PROFILE_NAMES, AGENT_IN_COMMAND] });
    return true;
  }
  if (method !== "POST") return false;
  if (role !== "operator") { json(403, { error: "Only the owner can change the autonomy profile." }); return true; }
  const { profile, acceptedAgentInCommand } = JSON.parse(await readBody(req));
  if (profile !== AGENT_IN_COMMAND && !isProfileName(profile)) { json(400, { error: "Invalid profile" }); return true; }
  if (profile === AGENT_IN_COMMAND && acceptedAgentInCommand !== true) {
    json(400, { error: "Accept the Agent in Command risks in Settings first." }); return true;
  }
  saveProfileName(profile, acceptedAgentInCommand === true);
  ctx.broadcastAll({ type: "settings_changed", settings: { autonomyProfile: profile } });
  json(200, { ok: true, profile });
  return true;
};

/** What asks, runs and is refused under each setting, in the words the settings show. */
const handleAskingTexts: RouteHandler = async (method, url, req, res) => {
  if (method !== "GET" || url.pathname !== "/api/autonomy/texts") return false;
  const { askingTexts } = await import("../../autonomy/asking-rules-text.js");
  jsonResponse(res, 200, askingTexts(), req);
  return true;
};

export const handleSystemRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // /api/health lives in routes/health.ts (first in the dispatch chain) —
  // it owns the route and reports the app version.

  // System status
  if (method === "GET" && url.pathname === "/api/system-status") {
    const { getSandboxStatus, probeDockerAvailable, isGuardedUsable } = await import("../../sandbox/index.js");
    const { loadProfileName } = await import("../../autonomy/profile-store.js");
    const { getMemoryCanaryStatus } = await import("../../server/background-jobs/memory-canary.js");
    const threatData = getThreatDashboard();
    const providerHealth = getProviderHealthStatus();
    const tStats = getToolStats();
    const sandboxStatus = getSandboxStatus();
    json(200, {
      profile: ctx.config.profile, toolApproval: ctx.config.toolApproval,
      autonomyProfile: loadProfileName(),
      retentionDays: ctx.config.retentionDays, logLevel: ctx.config.logLevel,
      sandbox: { mode: sandboxStatus.effectiveMode, ...sandboxStatus, dockerAvailable: await probeDockerAvailable(), guardedAvailable: isGuardedUsable() },
      security: { threatsBlocked: threatData.stats?.totalBlocked || 0, threatLevel: threatData.currentThreatLevel || "normal", recentEvents: (threatData.recentEvents || []).slice(0, 5) },
      providers: providerHealth,
      tools: { totalCalls: Object.values(tStats).reduce((sum, t) => sum + (t.totalCalls || 0), 0), successRate: getToolSuccessRate(), recentFailures: getRecentFailures(5) },
      memoryCanary: getMemoryCanaryStatus(),
      uptime: Math.floor(process.uptime()), memoryUsage: process.memoryUsage().heapUsed, nodeVersion: process.version,
    }); return true;
  }

  // Autonomy profiles are separate from /api/profile, the deployment profile
  // (home / dev / enterprise) and lives in config.json.
  if (await handleAutonomyProfile(method, url, req, res, ctx, _role)) return true;
  if (await handleAskingTexts(method, url, req, res, ctx, _role)) return true;

  // Profile switch
  if (method === "POST" && url.pathname === "/api/profile") {
    const body = await readBody(req);
    const { profile } = JSON.parse(body);
    if (!["home", "dev", "enterprise"].includes(profile)) { json(400, { error: "Invalid profile" }); return true; }
    const { PROFILE_DEFAULTS, saveConfig } = await import("../../config.js");
    const defaults = PROFILE_DEFAULTS[profile as keyof typeof PROFILE_DEFAULTS];
    ctx.config.profile = profile;
    ctx.config.toolApproval = defaults.toolApproval;
    ctx.config.retentionDays = defaults.retentionDays;
    ctx.config.logLevel = defaults.logLevel;
    saveConfig(ctx.config);
    json(200, { ok: true, profile, applied: defaults }); return true;
  }

  // Sandbox
  if (method === "GET" && url.pathname === "/api/sandbox") {
    const { getSandboxStatus, probeDockerAvailable, isGuardedUsable } = await import("../../sandbox/index.js");
    const status = getSandboxStatus();
    json(200, {
      mode: status.effectiveMode, ...status, dockerAvailable: await probeDockerAvailable(), guardedAvailable: isGuardedUsable(),
      dockerDownloadUrl: "https://www.docker.com/products/docker-desktop/",
      ...(process.platform === "win32" ? { windowsCage: await windowsCageView() } : {}),
    }); return true;
  }
  // The Windows network cage: one administrator prompt to install, repair or
  // remove the sandbox user and its fence. The prompt appears on the user's desktop.
  if (method === "POST" && url.pathname === "/api/sandbox/windows-cage") {
    if (process.platform !== "win32") { json(400, { error: "The Windows network cage only applies on Windows." }); return true; }
    const body = await readBody(req);
    const { action } = JSON.parse(body);
    if (action !== "install" && action !== "repair" && action !== "uninstall") { json(400, { error: "action must be install, repair or uninstall" }); return true; }
    const { installWinCage, uninstallWinCage } = await import("../../sandbox/win-cage-install.js");
    const result = action === "uninstall" ? await uninstallWinCage() : await installWinCage({ repair: action === "repair" });
    const { getSandboxStatus } = await import("../../sandbox/index.js");
    const status = getSandboxStatus();
    ctx.broadcastAll({ type: "settings_changed", settings: { sandbox: status } });
    json(result.ok ? 200 : 409, { ...result, mode: status.effectiveMode, ...status, windowsCage: await windowsCageView() }); return true;
  }
  if (method === "POST" && url.pathname === "/api/sandbox") {
    const body = await readBody(req);
    const { mode, acknowledgeUnconfinedHost, revokeUnconfinedHostAcknowledgement } = JSON.parse(body);
    if (revokeUnconfinedHostAcknowledgement === true) {
      const { getSandboxStatus, setUnconfinedHostAcknowledgement } = await import("../../sandbox/index.js");
      setUnconfinedHostAcknowledgement(false);
      const status = getSandboxStatus();
      ctx.broadcastAll({ type: "settings_changed", settings: { sandbox: status } });
      json(200, { ok: true, mode: status.effectiveMode, ...status }); return true;
    }
    if (acknowledgeUnconfinedHost === true) {
      const { getSandboxStatus, setUnconfinedHostAcknowledgement, SANDBOX_PROOF_PENDING_RETRY } = await import("../../sandbox/index.js");
      const current = getSandboxStatus();
      if (current.confined) { json(409, { error: "The effective sandbox is confined; there is no unconfined host state to acknowledge.", ...current }); return true; }
      // While the Windows cage is being verified nothing runs unconfined, and
      // an acknowledgement now would outlive a proof that is about to pass.
      if (current.proofPending) { json(409, { error: `${SANDBOX_PROOF_PENDING_RETRY} There is no unconfined host state to acknowledge until it finishes.`, ...current }); return true; }
      setUnconfinedHostAcknowledgement(true);
      const status = getSandboxStatus();
      ctx.broadcastAll({ type: "settings_changed", settings: { sandbox: status } });
      json(200, { ok: true, mode: status.effectiveMode, ...status }); return true;
    }
    if (mode !== "host" && mode !== "guarded" && mode !== "docker") { json(400, { error: "Invalid mode" }); return true; }
    const { setSandboxMode, getSandboxStatus } = await import("../../sandbox/index.js");
    const result = setSandboxMode(mode);
    const status = getSandboxStatus();
    if (result.ok) ctx.broadcastAll({ type: "settings_changed", settings: { sandbox: status } });
    json(result.ok ? 200 : 400, { ...result, mode: status.effectiveMode, ...status }); return true;
  }

  return false;
};
