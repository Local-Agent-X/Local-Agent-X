// The voice system this desktop's calls need, as one thing a paired phone can
// read and start (agentxos VOICE_SYSTEM_PATH / VOICE_SYSTEM_START_PATH, through
// the device http tunnel: broker-transport/device-paths.ts).
//
// The phone names no tier. The saved voice decides: a cloned voice needs its
// clone engine and Lite (the speech server that dispatches to it), any other
// sidecar voice needs Lite, and the in-process engine needs nothing. The status
// also lists every engine installed here (`engines`), and the phone may start
// one of those by name, so a cloned voice can be got ready before it is picked
// (VOICE_ENGINE_START_PATH; a clone engine brings Lite up first, as it needs
// it). So the phone can start what the user already installed, and nothing
// else: install, repair and stop stay on the desktop's Settings. The agent cannot
// reach these routes at all: they sit under /api/voices/setup, which
// rbac-agent-denials.ts refuses it.
//
// A cold start takes minutes and a tunnel request gives up after seconds, so a
// start answers at once with "starting" and runs on; the phone reads the status
// until it settles.

import type { RouteHandler } from "../../../server-context.js";
import { jsonResponse, safeParseBody } from "../../../server-utils.js";
import { createLogger } from "../../../logger.js";
import { resolveVoiceSettings } from "../../../voice/voice-session/settings.js";
import type { VoiceEngineStatus, VoiceSystemStatus } from "../../../broker-transport/vendor/voice.js";
import { VOICE_ENGINE_START_PATH, VOICE_SYSTEM_PATH, VOICE_SYSTEM_START_PATH } from "../../../broker-transport/vendor/voice.js";
import { tierById, type VoiceTier } from "./tiers.js";
import { isInstalled, probeHealth } from "./detection.js";
import { startTierAndWait, type StartOutcome } from "./process-control.js";
import { startFailureSummary } from "./handlers.js";

const logger = createLogger("routes.bridges.voice-setup.call-system");

/** The tiers a call needs for this engine and saved voice, in start order;
 *  null when calls run in-process and need none. */
export function callSystemTiers(engine: string, ttsVoice: string | undefined): VoiceTier[] | null {
  if (engine !== "python") return null;
  const clone = ttsVoice?.startsWith("vx:") ? "studio-vox" : ttsVoice?.startsWith("cb:") ? "studio" : null;
  return ["lite", clone].flatMap((id) => {
    const tier = id ? tierById(id) : undefined;
    return tier ? [tier] : [];
  });
}

/** The sidecar engines a phone may start by name, in the order the status lists them. */
export const PHONE_STARTABLE_ENGINES = ["lite", "studio-vox", "studio"] as const;

/** What starting one engine takes: a clone engine dispatches through Lite, so Lite first. */
export function engineStartTiers(tier: VoiceTier): VoiceTier[] {
  const lite = tierById("lite");
  return tier.id !== "lite" && lite ? [lite, tier] : [tier];
}

export interface CallSystemDeps {
  tiers: () => VoiceTier[] | null;
  /** Every engine a phone may start (PHONE_STARTABLE_ENGINES' tiers). */
  engines: () => VoiceTier[];
  installed: (tier: VoiceTier) => boolean;
  healthy: (tier: VoiceTier) => Promise<boolean>;
  start: (tier: VoiceTier) => Promise<StartOutcome>;
}

export interface CallSystem {
  status(): Promise<VoiceSystemStatus>;
  /** Start what is not running, in the background; the status as of now. */
  start(): Promise<VoiceSystemStatus>;
  /** Start one installed engine (and Lite, for a clone engine) in the background;
   *  null for an id that is not one of them. */
  startEngine(id: string): Promise<VoiceSystemStatus | null>;
}

export function createCallSystem(deps: CallSystemDeps): CallSystem {
  let starting: Promise<void> | null = null;
  let lastFailure: string | null = null;
  /** Engines a start is bringing up, and the last failure of each. */
  const engineStarting = new Set<string>();
  const engineFailure = new Map<string, string>();

  async function engineStatus(tier: VoiceTier): Promise<VoiceEngineStatus> {
    const base = { id: tier.id, label: tier.label };
    if (engineStarting.has(tier.id)) return { ...base, state: "starting" };
    if (await deps.healthy(tier)) return { ...base, state: "running" };
    const failure = engineFailure.get(tier.id);
    return failure ? { ...base, state: "failed", message: failure } : { ...base, state: "stopped" };
  }

  async function systemStatus(): Promise<VoiceSystemStatus> {
    const tiers = deps.tiers();
    if (tiers === null || tiers.length === 0) return { state: "built-in", label: "Built-in voice" };
    const label = tiers[tiers.length - 1]!.label;
    const missing = tiers.find((t) => !deps.installed(t));
    if (missing) return { state: "not-installed", label, message: `${missing.label} is not installed on this computer. Install it from Settings → Media → Voice System there.` };
    if (starting || tiers.some((t) => engineStarting.has(t.id))) return { state: "starting", label };
    const up = await Promise.all(tiers.map(deps.healthy));
    if (up.every(Boolean)) return { state: "running", label };
    return lastFailure ? { state: "failed", label, message: lastFailure } : { state: "stopped", label };
  }

  async function status(): Promise<VoiceSystemStatus> {
    const engines = await Promise.all(deps.engines().filter(deps.installed).map(engineStatus));
    return { ...(await systemStatus()), engines };
  }

  /** Start each tier in order; the failure, for the user, or null when all came up. */
  async function startAll(tiers: VoiceTier[]): Promise<string | null> {
    for (const tier of tiers) {
      const outcome = await deps.start(tier);
      if (!outcome.ok) {
        // The summary's first line says what happened; the log tail stays on the desktop.
        const failure = `${tier.label} ${startFailureSummary(tier.id, outcome).split("\n")[0]}`;
        logger.warn(`[call-system] start from the phone failed: ${failure}`);
        return failure;
      }
    }
    logger.info(`[call-system] started from the phone: ${tiers.map((t) => t.id).join(" + ")}`);
    return null;
  }

  async function start(): Promise<VoiceSystemStatus> {
    const now = await systemStatus();
    if (now.state !== "stopped" && now.state !== "failed") return status();
    lastFailure = null;
    starting = startAll(deps.tiers()!).then((failure) => { lastFailure = failure; }).finally(() => { starting = null; });
    return status();
  }

  async function startEngine(id: string): Promise<VoiceSystemStatus | null> {
    const tier = deps.engines().find((t) => t.id === id && deps.installed(t));
    if (!tier) return null;
    if (engineStarting.has(id) || await deps.healthy(tier)) return status();
    engineFailure.delete(id);
    engineStarting.add(id);
    void startAll(engineStartTiers(tier))
      .then((failure) => { if (failure) engineFailure.set(id, failure); })
      .finally(() => { engineStarting.delete(id); });
    return status();
  }

  return { status, start, startEngine };
}

const callSystem = createCallSystem({
  tiers: () => {
    const settings = resolveVoiceSettings();
    return callSystemTiers(settings.engine, settings.ttsVoice);
  },
  engines: () => PHONE_STARTABLE_ENGINES.flatMap((id) => tierById(id) ?? []),
  installed: isInstalled,
  healthy: async (tier) => (await probeHealth(tier.healthUrl)).ok,
  start: startTierAndWait,
});

export const handleCallSystemRoutes: RouteHandler = async (method, url, req, res) => {
  if (method === "GET" && url.pathname === VOICE_SYSTEM_PATH) {
    jsonResponse(res, 200, await callSystem.status(), req);
    return true;
  }
  if (method === "POST" && url.pathname === VOICE_SYSTEM_START_PATH) {
    jsonResponse(res, 200, await callSystem.start(), req);
    return true;
  }
  if (method === "POST" && url.pathname === VOICE_ENGINE_START_PATH) {
    const body = await safeParseBody(req);
    const id = typeof body?.engine === "string" ? body.engine : "";
    const now = await callSystem.startEngine(id);
    if (now === null) jsonResponse(res, 400, { error: `No installed voice engine named "${id}".` }, req);
    else jsonResponse(res, 200, now, req);
    return true;
  }
  return false;
};
