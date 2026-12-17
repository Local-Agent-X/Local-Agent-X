// One body for every proactive message to the owner on a chat channel
// (telegram_send, whatsapp_send, discord_send, slack_send): the bridge must be
// connected and have an owner, a named target must be one the user authorized
// (or one the owner names in their own chat turn), the same text to the same target inside the window is skipped, and the text
// is formatted the way the channel's reply path formats it. Each channel's
// definition says only how to reach its bridge and what to tell the user.

import type { ToolDefinition, ToolResult } from "../types.js";
import type { ChannelType } from "../session/router.js";
import type { MessagingChannelDefinition } from "../session/channel-registry.js";
import { formatForChannel } from "../channel-formatter.js";
import { recentlyDone, markDone, fingerprintOf, describeAge } from "./idempotency.js";
import { callContextOf, sessionIdOf } from "../tool-execution/internal-args.js";
import { whoAsked } from "../tool-execution/who-asked.js";

// A scheduled job that retries shouldn't double-ping the user with the same text.
const OWNER_SEND_WINDOW_MS = 60_000;

/** A channel's bridge, as a send sees it. */
export interface OwnerChat {
  state: string;
  error?: string | null;
  /** Where a send goes when the call names no target: the owner's chat(s). */
  owners: string[];
  /** Every target a call may name: the owners and anyone the user allowed. */
  authorized: string[];
  send(target: string, wire: string, toOwner: boolean): Promise<boolean>;
}

export interface OwnerChatChannel {
  tool: string;
  app: MessagingChannelDefinition["displayName"];
  /** The reply path's formatting for this channel (channel-formatter.ts). */
  format: ChannelType;
  description: string;
  textHint: string;
  /** The optional argument naming one authorized target. */
  target: { arg: string; noun: string; description: string; scope: string };
  notSetUp: string;
  /** The sentence after "<app> bridge is not connected (state: ...)." */
  connectHint: string;
  noOwner: string;
  /** How the owner's own chat reads in the result, in place of its id. */
  ownerLabel?: string;
  /** The same id however it is written (digits only for a phone number). */
  normalize?: (id: string) => string;
  /** The live bridge, or null when the channel is not set up. */
  open(): OwnerChat | null | Promise<OwnerChat | null>;
}

/** The bot-token bridges (Telegram, Discord, Slack) share one status shape:
 *  their owner lock's ids are both the default and the whole allowlist. */
export interface BotTokenBridge {
  getStatus(): { state: string; error: string | null; allowedChatIds: string[] };
  sendMessage(id: string, text: string): Promise<boolean>;
}

export function botTokenOwnerChat(bridge: BotTokenBridge | null): OwnerChat | null {
  if (!bridge) return null;
  const status = bridge.getStatus();
  return {
    state: status.state, error: status.error, owners: status.allowedChatIds, authorized: status.allowedChatIds,
    send: (target, wire) => bridge.sendMessage(target, wire),
  };
}

const failure = (content: string): ToolResult => ({ content, isError: true });

/**
 * The call is in the owner's own chat turn: they sent the message it answers,
 * nobody else (tool-execution/who-asked.ts). A target they name there is theirs
 * to message, as it would be from their own phone. The Allowed list decides who
 * may talk to and command the agent, which has nothing to do with whom the owner
 * writes to (Peter, 2026-12-16: "I don't want to have to add someone's number to
 * an allowed list to message them"). The send still passes the profile's
 * external-comms rule (a card where it asks) and the private-content gate.
 * A scheduled job, a worker, an API run and another sender's turn stay on the
 * list: no one is there naming the person, and a page they read could.
 */
function ownersOwnTurn(args: Record<string, unknown>): boolean {
  if (callContextOf(args) !== "local") return false;
  const kind = whoAsked({ callContext: "local", sessionId: sessionIdOf(args) }).kind;
  return kind === "you-clean" || kind === "you-read-outside";
}

/** The target(s) a call sends to, or why it may not. */
function resolveTargets(channel: OwnerChatChannel, chat: OwnerChat, args: Record<string, unknown>): string[] | ToolResult {
  const norm = channel.normalize ?? ((id: string) => id);
  const requested = args[channel.target.arg] != null ? String(args[channel.target.arg]).trim() : "";
  if (!requested) return chat.owners;
  if (!norm(requested)) return failure(`${channel.target.arg} ${requested} is not a ${channel.target.noun}.`);
  // Outside the owner's own turn, confine sends to authorized targets. A
  // prompt-injected target must not be able to make an unattended run DM an
  // arbitrary attacker-controlled chat; the egress kernel gate is the outer
  // wall, this is the inner allowlist.
  const authorized = [...new Set(chat.authorized.map(norm).filter(Boolean))];
  if (!authorized.includes(norm(requested)) && !ownersOwnTurn(args)) {
    return failure(
      `${channel.target.arg} ${requested} is not an authorized ${channel.target.noun}. Outside the owner's own chat, ` +
      `${channel.tool} can only message ${channel.target.scope}: ${authorized.join(", ")}. In their own chat the owner can name anyone.`,
    );
  }
  return [requested];
}

async function sendToOwner(channel: OwnerChatChannel, args: Record<string, unknown>): Promise<ToolResult> {
  const text = String(args.text ?? "").trim();
  if (!text) return failure(`${channel.tool}: 'text' is required and cannot be empty.`);

  const chat = await channel.open();
  if (!chat) return failure(channel.notSetUp);
  if (chat.state !== "connected") {
    return failure(`${channel.app} bridge is not connected (state: ${chat.state}${chat.error ? `: ${chat.error}` : ""}). ${channel.connectHint}`);
  }
  if (chat.owners.length === 0) return failure(channel.noOwner);

  const targets = resolveTargets(channel, chat, args);
  if (!Array.isArray(targets)) return targets;

  // Idempotency: same text to the same target(s) within the window is treated
  // as a duplicate so a retrying scheduled job doesn't spam the user.
  const norm = channel.normalize ?? ((id: string) => id);
  const fp = fingerprintOf(channel.tool, targets.map(norm).join(","), text);
  const prior = recentlyDone(channel.tool, fp, OWNER_SEND_WINDOW_MS);
  if (prior) {
    return {
      content: `Identical ${channel.app} message was already sent ${describeAge(prior.ageMs)}. Skipped to avoid a duplicate ping.`,
      metadata: { skipped: "duplicate", ageMs: prior.ageMs },
    };
  }

  // Match the reply path's formatting (server/inbound-channel-runner.ts); the
  // bridge's own send splits the text under the channel's message cap.
  const wire = formatForChannel(text, channel.format).join("\n\n");
  const owners = new Set(chat.owners.map(norm));
  const results: string[] = [];
  let anyOk = false;
  for (const target of targets) {
    const toOwner = owners.has(norm(target));
    const label = toOwner && channel.ownerLabel ? channel.ownerLabel : target;
    const ok = await chat.send(target, wire, toOwner);
    if (ok) anyOk = true;
    results.push(ok ? `sent to ${label}` : `FAILED to send to ${label}`);
  }
  if (anyOk) markDone(channel.tool, fp, results.join("; "));
  return { content: `${channel.app}: ${results.join("; ")}.`, isError: !anyOk };
}

/** A proactive owner-message tool for one chat channel. */
export function ownerChatSendTool(channel: OwnerChatChannel): ToolDefinition {
  return {
    name: channel.tool,
    effect: { class: "non-idempotent" },
    description: channel.description,
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: channel.textHint },
        [channel.target.arg]: {
          type: "string",
          description: `${channel.target.description} In the owner's own chat, any ${channel.target.noun} they name; anywhere else, only ${channel.target.scope}.`,
        },
      },
      required: ["text"],
    },
    execute: (args: Record<string, unknown>) => sendToOwner(channel, args),
  };
}
