/**
 * What a Grok generation takes on the wire, where generations differ.
 *
 * Grok 5's guide (docs.grok.com/developers/grok-5-beta, read 2026-12-31) lists
 * one API for it, Responses, and its own reasoning levels: low, medium, high,
 * max. xAI calls Chat Completions deprecated, and it has no field for the
 * encrypted reasoning a Grok 5 step must be sent back. Earlier generations stay
 * on Chat Completions, which serves them, except for a step that uses Grok's
 * own search (adapters/xai-responses.ts).
 */
import { isXaiEndpoint } from "./adapters/xai-cache-routing.js";
import type { ReasoningEffort } from "./reasoning-effort.js";

/** grok-5-beta, grok-5, grok-5.1, grok-10; not grok-4.20. */
const GROK_5_ON = /^grok-(?:[5-9]|\d{2,})(?!\d)/i;

/** Is every request to this model sent over xAI's Responses API? */
export function usesXaiResponses(baseURL: string | undefined, model: string): boolean {
  return isXaiEndpoint(baseURL) && GROK_5_ON.test(model);
}

/** The `reasoning.effort` a think level is sent as on xAI's Responses API. From
 *  Grok 5 on the picker's top level ("Max", stored as xhigh) is the model's own
 *  `max`, and minimal, which it does not have, is its lowest. */
export function effortForXaiResponses(model: string, effort: ReasoningEffort): ReasoningEffort | "max" {
  if (!GROK_5_ON.test(model)) return effort;
  if (effort === "xhigh") return "max";
  return effort === "minimal" ? "low" : effort;
}
