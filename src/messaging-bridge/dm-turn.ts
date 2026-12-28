// One direct message from a bot channel's owner, run as a chat turn. The same
// for every messaging channel (Telegram, WhatsApp, Discord, Slack): a /stop reaches the
// running turn at once, a message sent while a turn runs steers it, and
// otherwise the message starts a turn with the channel's typing signal kept
// alive until the reply is sent.

import { splitMessage } from "../whatsapp-bridge/text-utils.js";
import type { BridgeReply } from "../whatsapp-bridge/index.js";
import { createLogger } from "../logger.js";
import type { InboundWords, StatedWords } from "./inbound-file.js";

const logger = createLogger("messaging-bridge");

/** What a bridge hands the server for one inbound message (server/bootstrap-bridges.ts). */
export interface InboundMessage extends InboundWords {
  from: string;
  name: string;
  text: string;
  sessionId: string;
  deliveryId?: string;
  deliveryFingerprint?: string;
  deliveryTarget?: string;
  preferVoiceReply?: boolean;
  intent?: "turn" | "steer";
}

export type InboundHandler = (message: InboundMessage) => Promise<string | BridgeReply | null>;

/** Sends one reply's text. True when every part reached the channel. */
export type ReplySender = (text: string, speakable: string, progress?: BridgeReply) => Promise<boolean>;

const CONTROL_COMMAND_IGNORABLE = /[\x00-\x1F\x7F\u00AD\u034F\u061C\u180E\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;

/** A message as a control command reads it: invisible characters dropped, lowercased. */
export function controlCommandKey(text: string): string {
  return text.replace(CONTROL_COMMAND_IGNORABLE, "").trim().toLowerCase();
}

/** Deliver a reply and settle its durable receipt. False keeps the provider's
 *  copy of the message pending, so a retry delivers it again. */
export async function deliverReply(channel: string, target: string, reply: string | BridgeReply | null, send: ReplySender): Promise<boolean> {
  if (!reply) return true;
  if (typeof reply === "string") return send(reply, reply);
  if (reply.deferDelivery) return false;
  let delivered: boolean;
  try { delivered = await send(reply.text, reply.speakable ?? reply.text, reply); }
  catch (error) {
    await reply.acknowledgeDelivery?.(false).catch(() => {});
    throw error;
  }
  try { await reply.acknowledgeDelivery?.(delivered); }
  catch (error) { logger.error(`[${channel}] Delivery acknowledgement failed for ${target}:`, (error as Error).message); }
  return delivered;
}

/** Send text in chunks under the channel's limit, skipping parts a retry already delivered.
 *  `prefix` names the parts in the delivery progress. */
export async function sendTextInParts(
  text: string,
  limit: number,
  sendOne: (chunk: string) => Promise<boolean>,
  progress?: Pick<BridgeReply, "isDeliveryPartComplete" | "acknowledgeDeliveryPart">,
  prefix = "text",
): Promise<boolean> {
  const chunks = splitMessage(text, limit);
  for (let index = 0; index < chunks.length; index++) {
    const part = `${prefix}:${index}`;
    if (progress?.isDeliveryPartComplete?.(part)) continue;
    if (!(await sendOne(chunks[index]))) return false;
    await progress?.acknowledgeDeliveryPart?.(part);
    if (chunks.length > 1) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return true;
}

export interface DmTurn {
  channel: string;
  /** The conversation, for the one-turn-at-a-time lock (a chat or DM channel id). */
  key: string;
  message: Omit<InboundMessage, "intent"> & StatedWords;
  onMessage: InboundHandler;
  /** Conversations with a turn running, shared across the bridge's messages. */
  running: Set<string>;
  send: ReplySender;
  /** Re-sent every `everyMs` while the turn runs. */
  typing?: { send: () => Promise<unknown>; everyMs: number };
  /** Runs as the message starts a turn; a stop or a steer starts none. */
  started?: () => void;
  /** Runs once a turn that started is over, delivered or not. */
  settled?: () => void;
}

/** Hand the message over without starting a turn: a stop, or steering for the
 *  running turn. A failure is the caller's to retry, so it never throws. */
async function answerOutsideTurn(turn: DmTurn, message: InboundMessage): Promise<boolean> {
  try {
    return await deliverReply(turn.channel, turn.key, await turn.onMessage(message), turn.send);
  } catch (e) {
    logger.error(`[${turn.channel}] Stop or steer failed for ${turn.key}:`, (e as Error).message);
    return false;
  }
}

/** Run one owner message. False when it failed or its reply did not reach the channel; never throws. */
export async function runDmTurn(turn: DmTurn): Promise<boolean> {
  const { channel, key, message, onMessage, running, send } = turn;
  const cmd = controlCommandKey(message.text);
  // Intercepted before the running-turn check, so a stop works mid-turn and
  // does not depend on the model cooperating.
  if (cmd === "/stop" || cmd === "/cancel") {
    return answerOutsideTurn(turn, { ...message, text: cmd });
  }
  if (running.has(key)) {
    return answerOutsideTurn(turn, { ...message, intent: "steer" });
  }
  const sendTyping = () => { turn.typing?.send().catch(() => {}); };
  sendTyping();
  const typingTimer = turn.typing ? setInterval(sendTyping, turn.typing.everyMs) : null;
  running.add(key);
  turn.started?.();
  try {
    return await deliverReply(channel, key, await onMessage(message), send);
  } catch (e) {
    logger.error(`[${channel}] Agent error for ${key}:`, (e as Error).message);
    await send("Something went wrong. Try again?", "Something went wrong. Try again?").catch(() => false);
    return false;
  } finally {
    if (typingTimer) clearInterval(typingTimer);
    running.delete(key);
    turn.settled?.();
  }
}
