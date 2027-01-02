/**
 * How much is left of the plan a chat runs on, as its context reading carries
 * it (GET /api/sessions/<id>/context `planUsage`) to the desktop's Overview and
 * the phone's context sheet:
 *
 *   reported  the provider's own numbers, from its latest reply. They are of the
 *             whole account, so a chat shows what any chat's reply brought.
 *   waiting   this plan reports them, and no reply has brought any that still
 *             hold: none since the start or the sign-in, or every window has
 *             reset since.
 *   none      there are none to show, and `note` says why.
 *
 * Decided by the provider and by the credential its turn really carries. A
 * Codex turn always carries the ChatGPT sign-in (canonical-loop/adapters/
 * codex-transport.ts), also with an OpenAI API key configured.
 *
 * usage-windows.ts records the numbers, which Claude's and ChatGPT's replies
 * bring. Grok's do not, so for a Grok subscription xAI is asked, in the
 * background (xai-usage.ts): after a turn (planUsageAfterTurn), and when
 * somebody opens the numbers and they are old (refreshOldPlanUsage).
 */
import { claudeSignInRoute } from "../auth/anthropic.js";
import { loadTokens } from "../auth/index.js";
import { loadXaiTokens } from "../auth/xai.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
import { isCloudModel } from "../ollama-cloud.js";
import { isCloudModelTarget } from "../session/private-session.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { getSetting } from "../settings.js";
import { noUsageYet, planWarning, type PlanNumbers, type PlanWarning } from "./plan-pace.js";
import type { ProviderId } from "./provider-ids.js";
import { PROVIDERS } from "./registry.js";
import { providerUsage, usageUnavailable, type UsageProvider, type UsageWindow } from "./usage-windows.js";
import { isXaiUsageAsked, refreshXaiUsage } from "./xai-usage.js";

export interface PlanUsageWindow {
  id: string;
  /** "5-hour limit", "Weekly limit (Opus)". */
  label: string;
  /** Whole percent still unspent; 0 and 100 only when it is all or none spent. */
  remainingPercent: number;
  /** Epoch ms, when the provider said. */
  resetsAt?: number;
}

export interface PlanUsage {
  provider: string;
  label: string;
  state: "reported" | "waiting" | "none";
  /** Empty unless `reported`. */
  windows: PlanUsageWindow[];
  /** When the numbers arrived, epoch ms; with `reported` only. */
  at?: number;
  /** What to say in place of numbers; absent with `reported`. */
  note?: string;
  /** Newer numbers are being asked for: read this again in a few seconds. */
  refreshing?: true;
  /** A limit will run out before it resets, or has (plan-pace.ts); with `reported` only. */
  warning?: PlanWarning;
}

/** Where a chat's plan numbers come from, or why there are none. */
type PlanSource = { reads: UsageProvider } | { none: string };

const SHOWS_AFTER_REPLY = "Shows after the next reply.";
const BILLED_PER_USE = "Runs on an API key, billed per use. There is no plan limit.";
const OWN_COMPUTER = "Runs on your own computer. There is no plan limit.";
const NOT_REPORTED = "This service doesn't report a plan limit.";

const PLAN_SOURCES: Record<ProviderId, (model: string) => PlanSource> = {
  anthropic: () => {
    const route = claudeSignInRoute();
    if (route === null) return { none: "Not signed in to Claude." };
    return route === "http" || providerUsage("anthropic") ? { reads: "anthropic" } : { none: "Claude's command line doesn't report the plan's limit." };
  },
  "anthropic-api": () => ({ none: BILLED_PER_USE }),
  codex: () => (loadTokens() ? { reads: "codex" } : { none: "Not signed in to ChatGPT." }),
  openai: () => ({ none: BILLED_PER_USE }),
  // A Grok subscription's sign-in goes before a key (auth-provider.ts).
  xai: () => {
    if (!loadXaiTokens()) return { none: hasXaiKey() ? BILLED_PER_USE : "Grok isn't connected." };
    return usageUnavailable("xai") ? { none: "Grok isn't reporting usage right now." } : { reads: "xai" };
  },
  // A key may be on Google's free tier, so it is not said to be billed.
  gemini: () => ({ none: NOT_REPORTED }),
  // The local picker also offers Ollama's cloud models.
  local: (model) => ({ none: isCloudModel(model) || isCloudModelTarget({ provider: "local", model }) ? NOT_REPORTED : OWN_COMPUTER }),
  "ollama-cloud": () => ({ none: NOT_REPORTED }),
  custom: (model) => {
    const baseUrl = getSetting<string>("customBaseUrl");
    return { none: !baseUrl || isCloudModelTarget({ provider: "custom", baseUrl, model }) ? NOT_REPORTED : OWN_COMPUTER };
  },
};

/** Where a turn's key may come from (auth-provider.ts `resolve`). */
function hasXaiKey(): boolean {
  const name = PROVIDERS.xai.envKey;
  return !!name && !!(getSecretsStoreSingleton()?.get(name) || process.env[name]);
}

/** The providers whose numbers take a request of their own. */
const ASKED = new Map<string | undefined, { refresh(opts: { ifOld: boolean }): Promise<void>; isAsked(): boolean }>([
  ["xai", { refresh: refreshXaiUsage, isAsked: isXaiUsageAsked }],
]);

/** A turn on `provider` ended, and used some of its plan. */
export function planUsageAfterTurn(provider: string | undefined): void {
  void ASKED.get(provider)?.refresh({ ifOld: false });
}

/** Somebody opened the numbers of a chat on `provider` and `model`. While they
 *  warn, another plan may be the one to go to, so its numbers are asked for too. */
export function refreshOldPlanUsage(provider: string, model: string): void {
  const of = planUsageOf(provider, model).warning ? ASKED.keys() : [provider];
  for (const id of of) void ASKED.get(id)?.refresh({ ifOld: true });
}

/** The providers that report a plan, by what a person calls it. */
const PLAN_NAMES: Record<UsageProvider, string> = { anthropic: "Claude", codex: "ChatGPT", xai: "Grok" };

/** The plan usage of a chat on `provider` and `model`, for somebody whose clock is in `timeZone`. */
export function planUsageOf(provider: string, model: string, now = Date.now(), timeZone?: string): PlanUsage {
  const known = knownPlanUsage(provider, model, now, timeZone);
  const warning = warningOf(known, model, now, timeZone);
  const usage = warning ? { ...known, warning } : known;
  const isAsked = [...ASKED].some(([id, { isAsked }]) => (id === provider || warning) && isAsked());
  return isAsked ? { ...usage, refreshing: true } : usage;
}

function warningOf({ provider, state }: PlanUsage, model: string, now: number, timeZone: string | undefined): PlanWarning | undefined {
  const numbers = (of: UsageProvider): PlanNumbers[] => {
    const usage = knownPlanUsage(of, "", now).state === "reported" && providerUsage(of);
    return usage ? [{ name: PLAN_NAMES[of], ...usage }] : [];
  };
  if (state !== "reported" || !isPlanName(provider)) return undefined;
  const [mine] = numbers(provider);
  // In local-only mode no hosted plan is one to go to.
  const others = isLocalOnlyMode() ? [] : Object.keys(PLAN_NAMES).filter(isPlanName).filter((p) => p !== provider).flatMap(numbers);
  return mine && planWarning(mine, model, others, now, timeZone);
}

function isPlanName(provider: string): provider is UsageProvider {
  return Object.hasOwn(PLAN_NAMES, provider);
}

function knownPlanUsage(provider: string, model: string, now: number, timeZone?: string): PlanUsage {
  if (!Object.hasOwn(PLAN_SOURCES, provider)) {
    return { provider, label: provider, state: "none", windows: [], note: provider ? "This AI provider is not available." : "No AI provider is set up yet." };
  }
  const id = provider as ProviderId;
  const of = { provider: id, label: PROVIDERS[id].label };
  const source = PLAN_SOURCES[id](model);
  if ("none" in source) return { ...of, state: "none", windows: [], note: source.none };
  const usage = providerUsage(source.reads);
  // A window whose reset has passed is a new one, and nothing is known of it yet.
  const windows = (usage?.windows ?? []).filter((w) => w.resetsAt === undefined || w.resetsAt > now).map(whatIsLeft);
  if (!usage || windows.length === 0) {
    const notYet = usage?.notYet && usage.notYet.resetsAt > now ? noUsageYet(usage.notYet, now, timeZone) : SHOWS_AFTER_REPLY;
    return { ...of, state: "waiting", windows: [], note: notYet };
  }
  return { ...of, state: "reported", windows, at: usage.at };
}

function whatIsLeft({ id, label, usedFraction, resetsAt }: UsageWindow): PlanUsageWindow {
  const left = (1 - usedFraction) * 100;
  return {
    id,
    label: limitName(label),
    remainingPercent: left <= 0 ? 0 : left >= 100 ? 100 : Math.min(99, Math.max(1, Math.round(left))),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

/** "weekly (Opus)" is the "Weekly limit (Opus)". */
function limitName(label: string): string {
  const [, name, of = ""] = /^(.*?)( \(.*\))?$/.exec(label)!;
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} limit${of}`;
}
