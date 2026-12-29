// The one ask behind ADR 0005: every channel that sends a vault secret off the
// machine (browser fill, http_request, connector_create, email_setup) consults
// SecretsStore.destinationDecision, and when the ladder ends in "ask" this
// gate gets the user's yes for the pair. A yes persists the (secret,
// destination) pair on the record, so the next use at that destination costs
// nothing.
//
// How the yes is got depends on who is watching the run, which the gate reads
// off the call's own stamps (tool-execution/internal-args.ts), never off a flag
// each caller has to remember to pass. In the chat: a card per pair. With no
// one watching (a scheduled job, a background op) or no card sink: one
// needs-you refusal naming every pair the call needs, which an unattended run
// parks in the user's inbox (tool-execution/deferred-call.ts parkNeedsUser).
// The user's Approve there re-runs this exact call carrying `_userGrant`,
// which stands in for the cards for those pairs and is kept the way a card's
// yes is.

import { getApprovalManager } from "./approval-manager.js";
import { appHeldSecretRefusal, normalizeDestination, type SecretsStore } from "./secrets.js";
import { declined, err, needsUser } from "./tools/result-helpers.js";
import { callContextOf, onEventOf, operationIdOf, toolCallIdOf, unattendedCall, userGrantOf } from "./tool-execution/internal-args.js";
import { commandAnswer } from "./autonomy/agent-in-command.js";
import type { AskRecord } from "./tool-execution/owner-yes.js";
import { boundAgentSecretRefusal } from "./session/agent-binding.js";
import type { ToolResult } from "./types.js";

export interface SecretDestinationCall {
  store: SecretsStore;
  sessionId: string;
  toolName: string;
  /** The tool call's arguments, stamps included: the card's id and event
   *  sink, whether anyone is watching, and the user's yes from the inbox. */
  call: Record<string, unknown>;
  /** The user's yes from the inbox covers this one call and is not kept: the
   *  credential fill, where it fills once (secret-fill.ts). The parked item
   *  then says only that the call runs once. A card's yes is kept either way. */
  oneShot?: boolean;
}

export interface SecretDestinationPair {
  name: string;
  destination: string;
  /** What the secret is about to do there, for the card: "Send GITHUB_TOKEN to https://api.github.com". */
  purpose: string;
}

export type SecretDestinationOutcome =
  | { allowed: true }
  | { allowed: false; result: ToolResult };

/** The {{NAME}} placeholders a string references, each once. */
export function referencedSecretNames(input: string): string[] {
  return [...new Set([...input.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];
}

const ASKS: readonly AskRecord[] = [{ kind: "vault-secret" }];

const shown = (destination: string): string => normalizeDestination(destination) ?? destination;

/** No card can be raised: the refusal says where the user approves each pair,
 *  marked for the inbox so an unattended run parks the call, with the pairs
 *  the inbox's yes will keep (unless it is a one-shot yes) for the item to name. */
function nobodyToAsk(pairs: SecretDestinationPair[], oneShot: boolean): ToolResult {
  const kept = oneShot ? undefined : { kind: "secret-destination" as const, pairs: pairs.map((p) => ({ name: p.name, destination: shown(p.destination) })) };
  const named = pairs.map((p) => `secret "${p.name}" at ${shown(p.destination)}`).join(" and ");
  const where = pairs.map((p) => `Settings → Secrets → "${p.name}" and approve "${shown(p.destination)}"`).join(", then ");
  const one = pairs.length === 1;
  return needsUser(err(
    `First-use approval required for ${named}. ` +
    `${one ? "This secret was" : "These secrets were"} not captured by the current session, ${one ? "has" : "have"} not been pre-approved, and this call has no way to ask the user.`,
    { recovery: `Ask the user to open ${where} (one click, persists), or to re-run this from the chat, where it asks.` },
  ), pairs.map((p) => `${p.purpose}: the first use of "${p.name}" at ${shown(p.destination)} needs the user's yes.`).join(" "), ASKS, kept);
}

/** Whether a person is watching this call to answer a card: a chat turn with
 *  an event sink, never an unattended run (cron, delegated, api). */
export function canAskInChat(call: Record<string, unknown>): boolean {
  return !!onEventOf(call) && !unattendedCall(call);
}

/**
 * The one card for a (secret, destination) pair, raised in the chat this call
 * belongs to; true on the user's yes. `context` is the sentence the user
 * decides on; `args` are what the card shows and what a decline is
 * remembered by. The caller decides what a yes is kept as: the vault's
 * approval here, a scheduled job's key plan in cron/secret-plan-card.ts.
 */
export async function askSecretDestinationCard(card: {
  toolName: string;
  sessionId: string;
  call: Record<string, unknown>;
  context: string;
  args: { name: string; destination: string } & Record<string, string>;
}): Promise<boolean> {
  const onEvent = onEventOf(card.call);
  if (!onEvent) return false;
  const asked = await getApprovalManager().requestApprovalDetailed({
    toolName: card.toolName,
    toolCallId: toolCallIdOf(card.call) || `secret-destination-${card.args.name}`,
    sessionId: card.sessionId,
    context: card.context,
    args: card.args,
    alwaysAsk: true,
    // A vault secret used where the call sends it: Agent in Command runs it.
    asks: ASKS,
    emit: onEvent,
  });
  return asked.approved;
}

/**
 * Get the user's yes for each pair and persist it: their inbox yes to this
 * exact call if it carries one, else a card per pair in the chat (stopping at
 * the first no), else a needs-you refusal naming them all.
 */
export async function requestSecretDestinationApprovals(
  pairs: SecretDestinationPair[],
  ask: SecretDestinationCall,
): Promise<SecretDestinationOutcome> {
  if (pairs.length === 0) return { allowed: true };
  const { store, sessionId, toolName, call } = ask;
  if (userGrantOf(call, ASKS)) {
    if (!ask.oneShot) for (const pair of pairs) store.approveDestination(pair.name, pair.destination);
    return { allowed: true };
  }
  // Agent in Command uses the vault's secrets where the owner's work sends them,
  // attended or not. Its yes is not kept: the pair asks again under another profile.
  if (commandAnswer("vault-secret", { sessionId, operationId: operationIdOf(call), callContext: callContextOf(call) }) === "run") return { allowed: true };
  if (!canAskInChat(call)) return { allowed: false, result: nobodyToAsk(pairs, ask.oneShot === true) };
  for (const { name, destination, purpose } of pairs) {
    const where = shown(destination);
    const yes = await askSecretDestinationCard({
      toolName, sessionId, call, args: { name, destination: where },
      context: `${purpose}. The value goes from the vault straight there; the agent never sees it.`,
    });
    if (!yes) {
      return {
        allowed: false,
        result: declined(
          `The user did not approve sending "${name}" to ${where}.`,
          { recovery: "Do not retry this destination unchanged. Ask the user how they want to proceed, and continue with the rest of the request." },
        ),
      };
    }
    store.approveDestination(name, destination);
  }
  return { allowed: true };
}

/** Run the ladder for every pair a call binds, and ask only about the pairs
 *  where it ends in "ask". */
export async function gateSecretDestinations(
  pairs: SecretDestinationPair[],
  ask: SecretDestinationCall,
): Promise<SecretDestinationOutcome> {
  // The app's own names (an MCP sign-in) go nowhere from here, whatever the ladder says.
  const appHeld = pairs.map((p) => appHeldSecretRefusal(p.name)).find(Boolean);
  if (appHeld) {
    return { allowed: false, result: err(`Blocked: ${appHeld}.`, { recovery: "Do not retry with this secret. A remote MCP server's sign-in is used only by its own tools; continue with the rest of the request." }) };
  }
  // A personal agent's chat uses only the secrets of the connectors switched
  // on for it (session/agent-binding.ts). Refused before the ladder: no yes to
  // a destination card stands in for the switch.
  for (const pair of pairs) {
    const notThisAgents = boundAgentSecretRefusal(pair.name, ask.sessionId);
    if (notThisAgents) {
      return { allowed: false, result: err(`Blocked: ${notThisAgents}.`, { recovery: "Do not retry with this secret. Tell the user which service the request needs switched on, and continue with the rest of the request." }) };
    }
  }
  const pending = pairs.filter((p) => ask.store.destinationDecision(p.name, p.destination, { sessionId: ask.sessionId }) === "ask");
  return requestSecretDestinationApprovals(pending, ask);
}
