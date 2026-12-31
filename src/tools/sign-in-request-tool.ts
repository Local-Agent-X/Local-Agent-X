import type { ToolDefinition, ToolResult } from "../types.js";
import { canAskInChat } from "../secret-destination-gate.js";
import { onEventOf } from "../tool-execution/internal-args.js";
import { err } from "./result-helpers.js";

/** request_sign_in: puts a service's own sign-in button in the chat. The user
 *  presses it and approves at the service; the sign-in route refuses an
 *  agent (routes/bridges/integration-signin.ts), so this starts nothing. */
export const requestSignInTool: ToolDefinition = {
  name: "request_sign_in",
  readOnly: true,
  description:
    "Show the user a sign-in button in this chat for a service that signs in (Google, Microsoft, X and others), instead of sending them to Settings. " +
    "The user presses it and approves in their browser; you never do. Also how another account is added beside one already signed in, where connection_options says the service holds several. " +
    "Check connection_options first: the route must be ready.",
  parameters: {
    type: "object",
    properties: {
      service: { type: "string", description: "The service, as connection_options names it, e.g. 'Google'." },
      reason: { type: "string", description: "Why, in a sentence; shown on the card." },
    },
    required: ["service", "reason"],
  },
  async execute(args): Promise<ToolResult> {
    const { signInOffer } = await import("../integrations/sign-in-offer.js");
    const offer = signInOffer(String(args.service ?? ""));
    if ("error" in offer) return err(offer.error);
    const emit = onEventOf(args);
    if (!emit || !canAskInChat(args)) return err(`Nobody is in this chat to press the button. The user signs in at Settings → Tools & Integrations, the ${offer.name} card.`);
    emit({ type: "sign_in_request", ...offer, reason: String(args.reason ?? "") });
    const extra = offer.options.filter((option) => !option.checked).map((option) => `"${option.label}"`);
    const tick = extra.length > 0 ? ` Its unticked boxes give more access: ${extra.join("; ")}. Tell the user which to tick for what they asked, and that the rest can stay off.` : "";
    return { content: `A sign-in button for ${offer.name} is in the chat.${tick} When the user has signed in or cancelled, that arrives as their next message; end your turn here and continue then. On a phone the card does not show: the same button is in Settings → Tools & Integrations on the computer.` };
  },
};
