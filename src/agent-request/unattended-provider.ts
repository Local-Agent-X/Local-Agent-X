/**
 * Work nobody is watching (scheduled jobs, spawned agents, workers, reviews, autopilot, a spoken
 * turn) runs on the provider that was chosen for it or does not run. resolveProvider reports
 * that it left the chosen one for want of a credential; an ordinary chat turn refuses on that
 * (run-chat-turn/sign-in-refusal.ts), and every other caller passes its result through here
 * (unattended-provider.test.ts holds them to it).
 */
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { PROVIDERS } from "../providers/registry.js";
import { renewalFailureOf } from "../auth/renewal-outcome.js";
import { resolveProvider, type ProviderSwitch } from "./resolve-provider.js";

/** Display name for a provider id in what the user reads. An unrecognized id degrades to itself. */
export const providerLabel = (id: string): string =>
  ((PROVIDER_IDS as readonly string[]).includes(id) ? PROVIDERS[id as ProviderId].label : id);

/** What to say of a provider whose sign-in could not be renewed and was not refused; null when that is not why it has no credential. */
export function renewalTrouble(provider: string): string | null {
  const why = renewalFailureOf(provider);
  if (why === "unreachable") {
    return `${providerLabel(provider)}'s sign-in could not be renewed: its sign-in server could not be reached, or is failing. ` +
      "You don't need to sign in again. Check this computer's internet connection, then try again.";
  }
  if (why !== "unknown") return null;
  return `${providerLabel(provider)}'s sign-in could not be renewed, and Local Agent X couldn't tell why. ` +
    "Sign in again in Settings → AI & Models, or try once more: if renewing it works then, you don't need to.";
}

/** Nothing ran: the user has to connect the provider, or pick another. */
export class ProviderNotConnectedError extends Error {
  /** Its renewal did not get through for want of a network or a working sign-in server: trying again later can work. */
  readonly isInterrupted: boolean;
  constructor(readonly provider: string) {
    const trouble = renewalTrouble(provider);
    super(trouble !== null
      ? `${trouble} This did not run, and was not moved to another provider.`
      : `${providerLabel(provider)} isn't connected, or its sign-in has expired or been revoked. ` +
        "This did not run, and was not moved to another provider. Connect it in Settings → AI & Models, or pick another provider.");
    this.name = "ProviderNotConnectedError";
    this.isInterrupted = renewalFailureOf(provider) === "unreachable";
  }
}

/** The same resolution, or an error that says which provider has to be connected. */
export function onChosenProvider<T extends { provider: string; apiKey: string; providerSwitch?: ProviderSwitch }>(resolved: T): T {
  const left = resolved.providerSwitch?.reason === "credential-unavailable" ? resolved.providerSwitch.from : null;
  if (left === null && resolved.apiKey !== "") return resolved;
  throw new ProviderNotConnectedError(left ?? resolved.provider);
}

type ResolveArgs = Parameters<typeof resolveProvider>;

/** For a worker. `pin` is a choice, and binds. `hint` is a model's own suggestion: one that has no
 *  credential is no suggestion, and the worker runs on the user's chosen provider, which binds. */
export async function resolveWorkerProvider(
  config: ResolveArgs[0], secretsStore: ResolveArgs[1], dataDir: ResolveArgs[2],
  { pin, hint }: { pin?: { provider?: string; model?: string } | null; hint?: string },
): ReturnType<typeof resolveProvider> {
  const resolved = await resolveProvider(config, secretsStore, dataDir, pin?.provider ?? hint, pin?.model || undefined);
  const isHintRefused = !pin?.provider && !!hint && resolved.providerSwitch?.reason === "credential-unavailable";
  return onChosenProvider(isHintRefused ? await resolveProvider(config, secretsStore, dataDir) : resolved);
}
