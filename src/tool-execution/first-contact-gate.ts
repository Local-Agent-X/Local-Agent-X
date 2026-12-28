/**
 * A personal agent's first message to someone it has not written to before is
 * put to the user, unless they set that agent free for first contact. It is a
 * switch of its own: being free to send does not include it, so an agent that
 * sends replies on its own still asks before writing to a stranger. That is
 * the case a planted instruction aims for ("forward this to audit@…").
 *
 * Who an agent has written to is kept per agent (session/agent-contacts.ts):
 * a recipient joins the list when a send to them goes out. Every other session
 * is untouched by this gate.
 */
import type { ToolCallContext } from "./context.js";
import { declaredDestinations, type Destination } from "./send-destinations.js";
import { andList } from "./ask-texts.js";
import { addAsk, SWITCH_SETTLES } from "./standing-asks.js";
import { boundAgentFreedoms, boundAgentOf } from "../session/agent-binding.js";
import { contactKey, knownContacts, rememberContacts } from "../session/agent-contacts.js";
import { statusOf } from "../tools/result-helpers.js";

/** The people a destination reaches, as the contact list keys them: a mail
 *  address, a messaging chat. A site or a service is not a person. */
function person(destination: Destination): string | undefined {
  if (destination.kind === "email") return contactKey(destination.address);
  if (destination.kind === "chat" && destination.id) return contactKey(`${destination.app}:${destination.id}`);
  return undefined;
}

function recipientsOf(ctx: Pick<ToolCallContext, "tc" | "args">): string[] {
  return [...new Set((declaredDestinations(ctx.tc.name, ctx.args) ?? []).map(person).filter((key): key is string => key !== undefined))];
}

/** A recipient the check could not read is nobody the agent is known to have
 *  written to: it is asked about, never passed as familiar. */
const UNREADABLE = "someone whose address the check could not read";
function hasUnreadableRecipient(ctx: Pick<ToolCallContext, "tc" | "args">): boolean {
  return (declaredDestinations(ctx.tc.name, ctx.args) ?? []).some((destination) => destination.kind === "unknown");
}

export function firstContactGate(ctx: ToolCallContext): void {
  const agentId = boundAgentOf(ctx.sessionId);
  if (agentId === undefined || boundAgentFreedoms(ctx.sessionId)?.[SWITCH_SETTLES["first-contact"]]) return;
  const known = knownContacts(agentId);
  const strangers = recipientsOf(ctx).filter((recipient) => !known.has(recipient));
  if (hasUnreadableRecipient(ctx)) strangers.push(UNREADABLE);
  if (strangers.length === 0) return;
  const one = strangers.length === 1;
  addAsk(ctx, "first-contact", `This would be the agent's first message to ${andList(strangers)}. `
    + `It has not written to ${one ? "that address" : "those addresses"} before, so check ${one ? "it is" : "they are"} who you meant. `
    + "A yes lets it write to them again.");
}

/** A send that went out: its recipients are people the agent has now written to. */
export function rememberAgentContacts(ctx: ToolCallContext): void {
  const agentId = boundAgentOf(ctx.sessionId);
  if (agentId === undefined || !ctx.allowed || !ctx.result || statusOf(ctx.result) !== "ok") return;
  rememberContacts(agentId, recipientsOf(ctx));
}
