/**
 * What a person is told when a turn failed because its model's server could
 * not be reached: which server, and what to do. With Ollama not running, a
 * phone showed only "transport_error: Connection error.", which reads as if
 * the phone had lost the computer (2026-12-28).
 *
 * Decided from the error's own facts (provider-error.ts: nothing listening on
 * this machine, or a connection that was never made), never from its wording,
 * and named from the op, for every provider. The text rides the error event
 * beside the machine's code and message (`userMessage`); public/shown-error.ts puts
 * it on every surface. Nothing here changes what the turn does next.
 */
import type { Op } from "../../ops/types.js";
import { isThisMachine, type ProviderErrorFields } from "../../provider-error.js";
import { PROVIDERS } from "../../providers/registry.js";
import { canonicalProviderId, PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { lastRuntimeServing } from "../../local-runtimes/cache.js";
import { isCloudModel } from "../../ollama-cloud.js";
import { getRuntimeConfig } from "../../config.js";
import { getSetting } from "../../settings.js";

/** `runs`: the owner's own server, theirs to start; its address when known. */
interface ModelServer { name: string; runs?: { at: string | null; sure: boolean } }

/** What anyone but the owner is told: a caller's app, a peer, a sender on a
 *  messaging channel. The owner's words name their servers and addresses. */
export const UNREACHABLE_TO_OTHERS = "The model behind this assistant can't be reached right now. Its owner can see why in Local Agent X.";

/** The same, for a failure in the provider's own raw text, whatever it holds. */
export const TROUBLE_TO_OTHERS = "The model behind this assistant had trouble answering. Its owner can see why in Local Agent X.";

/** A URL's host and port, without a user name or password in it. */
function hostOf(url: string | undefined): string | null {
  try { return url ? new URL(url).host || null : null; } catch { return null; }
}

function providerOf(op: Op): ProviderId | null {
  const descriptor = op.runtimeDescriptor?.kind === "delegated-op" ? op.runtimeDescriptor : undefined;
  const id = canonicalProviderId(descriptor && "provider" in descriptor ? descriptor.provider : op.contextPack?.routing?.preferredProvider);
  return (PROVIDER_IDS as readonly (string | undefined)[]).includes(id) ? id as ProviderId : null;
}

function modelServerOf(op: Op): ModelServer | null {
  const provider = providerOf(op);
  if (!provider) return null;
  if (provider === "custom") return { name: "your custom provider", runs: { at: hostOf(getSetting<string>("customBaseUrl")), sure: true } };
  if (provider !== "local") return { name: PROVIDERS[provider].label };
  const model = op.model ?? "";
  if (isCloudModel(model)) return { name: PROVIDERS["ollama-cloud"].label };
  const runtime = lastRuntimeServing(model);
  if (runtime) return { name: runtime.label, runs: { at: hostOf(runtime.endpoint.baseUrl), sure: true } };
  // No sweep since the app started has seen the model: it was asked for at
  // Ollama's address (adapters/openai-compat/resolve-target.ts), but it may
  // live in another program.
  return { name: "Ollama", runs: { at: hostOf(getRuntimeConfig().ollamaUrl), sure: false } };
}

/** The provider an op runs on, by the name its owner knows. Null when the op
 *  does not say, or only its address is a guess. */
export function modelServerName(op: Op): string | null {
  const server = modelServerOf(op);
  return !server || server.runs?.sure === false || op.contextPack?.routing?.preferredProvider === "custom" ? null : server.name;
}

/**
 * The words for `error` when the op's model server could not be reached;
 * undefined for any other error, and for an op that names no provider.
 */
export function unreachableNotice(op: Op, error: ProviderErrorFields): string | undefined {
  if (!error.unreachable && !error.refusedOnLoopback) return undefined;
  const server = modelServerOf(op);
  if (!server) return undefined;
  const again = op.lane === "interactive" ? "send your message again" : "run this again";
  const { runs } = server;
  // Refused here, by a server that isn't here: what is down is what the
  // connection goes through.
  if (error.refusedOnLoopback && (!runs || (runs.at && !isThisMachine(new URL(`http://${runs.at}`).hostname)))) {
    return `Couldn't reach ${server.name}: the connection to it goes through something on your computer, such as a proxy, and that isn't running. Start it, or stop using it, then ${again}.`;
  }
  if (!runs) return `Couldn't reach ${server.name}. Check your computer's internet connection, then ${again}.`;
  const { at, sure } = runs;
  const where = at ? ` at ${at}` : "";
  if (!sure) return `Couldn't reach the server for the local model ${op.model ?? ""}: nothing answered${where}, Ollama's address. Start Ollama, or the program you run this model in, then ${again}.`;
  if (error.refusedOnLoopback) return `Couldn't reach ${server.name}: it isn't running on your computer${at ? ` (${at})` : ""}. Start it, then ${again}.`;
  return `Couldn't reach ${server.name}${where}. Check that it is running there, then ${again}.`;
}

/** What an error event carries for people when the model's server could not be
 *  reached: the owner's words, and everyone else's. Empty for any other error. */
export function unreachableWords(op: Op, error: ProviderErrorFields): { userMessage?: string; othersMessage?: string } {
  if (!error.unreachable && !error.refusedOnLoopback) return {};
  const userMessage = unreachableNotice(op, error);
  return { ...(userMessage ? { userMessage } : {}), othersMessage: UNREACHABLE_TO_OTHERS };
}
