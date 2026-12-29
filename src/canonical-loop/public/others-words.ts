/**
 * What anyone but the owner is told when a turn runs into an error: a caller's
 * app, a peer, a sender on a messaging channel. The owner's text can name
 * their servers, files and accounts, so every `error` event carries these
 * words beside it (ErrorEventBody, ../types.ts), and none of them holds
 * anything of the error's own text. Which sentence a failed model call gets is
 * decided here and nowhere else.
 */
import type { ProviderErrorFields } from "../../provider-error.js";
import { classify } from "../../resilience-policy.js";
import { MODEL_REFUSAL_CODE } from "../adapters/model-stop.js";

export const UNREACHABLE_TO_OTHERS = "The model behind this assistant can't be reached right now. Its owner can see why in Local Agent X.";

/** The model's own no: sending the same words again gets the same answer. */
export const REFUSED_TO_OTHERS = "The model behind this assistant declined this request under its content policy. Rephrase it and send it again.";

/** Any other failure, whatever its raw text holds. */
export const TROUBLE_TO_OTHERS = "The model behind this assistant had trouble answering. Its owner can see why in Local Agent X.";

/** The sentence for a failed model call, reported by its adapter or thrown. */
export function othersWords(error: ProviderErrorFields & { code?: string; message: string }): string {
  if (error.unreachable || error.refusedOnLoopback) return UNREACHABLE_TO_OTHERS;
  if (error.code === MODEL_REFUSAL_CODE || classify(error) === "contentFilter") return REFUSED_TO_OTHERS;
  return TROUBLE_TO_OTHERS;
}
