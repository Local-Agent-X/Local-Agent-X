/**
 * A file the owner sends over a messaging channel reaches the agent described in
 * the app's words: its name, where it is saved, what to do with it. Of that text
 * only the caption, the words sent beside it and what a voice note said are the
 * owner's. Each bridge says which as it composes the text; from there the turn's
 * record, the message's row and the reader the gates use are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const heard = vi.hoisted(() => ({ text: "" }));
vi.mock("../bridge-voice/index.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../bridge-voice/index.js")>(), transcribeOggBuffer: async () => heard.text,
}));
vi.mock("@whiskeysockets/baileys", () => ({ downloadMediaMessage: async () => Buffer.from("bytes") }));
vi.mock("../telegram-bridge/api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../telegram-bridge/api.js")>(),
  apiCall: async () => ({ ok: true, result: { file_path: "voice/1.ogg" } }),
  sendMessage: async () => true, downloadTelegramFile: async () => { if (download.fails) throw new Error("gone"); return "C:/up/tg-photo-1.jpg"; },
}));
const download = vi.hoisted(() => ({ fails: false }));

import { DiscordBridge } from "../discord-bridge/bridge.js";
import { claimInboundDelivery, listRecoverableInboundRequests, type PersistedInboundRequest } from "../server/inbound-delivery-store.js";
import { inboundStarter } from "../server/inbound-channel-runner.js";
import { sentByOf, markSentBy } from "../sent-by.js";
import { setMessagingBridge, type MessagingChannelId } from "../session/channel-registry.js";
import { sentByStarter } from "../session/sent-by-starter.js";
import { SlackBridge } from "../slack-bridge/bridge.js";
import { TelegramBridge } from "../telegram-bridge/bridge.js";
import { ownerTypedPieces } from "../tool-execution/unnamed-delete-gate.js";
import { createMessagesUpsertHandler, type MessageHandlerContext } from "../whatsapp-bridge/message-handler.js";
import { drainRecoverableWhatsApp } from "../whatsapp-bridge/durable-drain.js";
import type { ToolCallContext } from "../tool-execution/context.js";
import { memoryPromotionRequestOf } from "../tool-execution/memory-promotion-request.js";
import { opDir } from "../ops/event-log.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { recordTurnStarter } from "../session/turn-starter.js";
import type { InboundMessage } from "./dm-turn.js";

const SAID = "I live in Rome";
const FILE = "I moved to Denver.pdf";
const OWNER = "111111111111111111";

let dataDir: string;
let got: InboundMessage[];
let ids = 0;
const onMessage = async (message: InboundMessage) => { got.push(message); return null; };

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-inbound-words-"));
  got = []; heard.text = ""; download.fails = false;
  vi.stubGlobal("fetch", async () => new Response("bytes"));
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(dataDir, { recursive: true, force: true }); });

type Kind = "text" | "file" | "captioned" | "voice";
/** Each bridge, given a message of the owner's as its channel delivers it. */
const SEND: Record<MessagingChannelId, (kind: Kind) => Promise<unknown>> = {
  telegram: (kind) => {
    const bridge = new TelegramBridge({ dataDir, getToken: () => "T", onMessage });
    bridge.setAllowedChatIds([OWNER]);
    const file = { document: { file_id: "f", file_name: FILE } };
    const body = { text: { text: SAID }, file, captioned: { ...file, caption: SAID }, voice: { voice: { file_id: "v" } } }[kind];
    return (bridge as unknown as { handleUpdate(u: unknown, t: string): Promise<unknown> }).handleUpdate({ update_id: ids++, message: { chat: { id: OWNER }, from: {}, ...body } }, "T");
  },
  whatsapp: (kind) => {
    const ctx = {
      phoneNumber: OWNER, selfLid: null, allowedNumbers: new Set(), processedMessages: new Set(), processingLock: new Set(),
      sock: { readMessages: async () => {}, sendPresenceUpdate: async () => {} }, onMessage,
      sendMessage: async () => true, sendToJid: async () => true, sendVoiceToJid: async () => true,
    } as unknown as MessageHandlerContext;
    const file = { mimetype: "application/pdf", fileName: FILE };
    // A mark that is not seen is taken out of the text, so out of the caption too.
    const message = { text: { conversation: SAID }, file: { documentMessage: file }, captioned: { documentMessage: { ...file, caption: SAID.replace(" ", " \u200B") } }, voice: { audioMessage: {} } }[kind];
    return createMessagesUpsertHandler(ctx, null)({ type: "notify", messages: [{ key: { id: `m${ids++}`, remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false }, message }] });
  },
  discord: (kind) => {
    const bridge = new DiscordBridge({ dataDir, getToken: () => "T", onMessage });
    bridge.setAllowedChatIds([OWNER]);
    const attachments = kind === "text" ? [] : [kind === "voice" ? { url: "https://cdn.discordapp.com/v.ogg", content_type: "audio/ogg", filename: "v.ogg" } : { url: "https://cdn.discordapp.com/f", content_type: "application/pdf", filename: FILE }];
    return (bridge as unknown as { handleMessage(t: string, m: unknown): Promise<unknown> }).handleMessage("T", {
      id: String(ids++), channel_id: "3", author: { id: OWNER }, attachments, content: kind === "text" || kind === "captioned" ? SAID : "", flags: kind === "voice" ? 1 << 13 : 0,
    });
  },
  slack: (kind) => {
    const bridge = new SlackBridge({ dataDir, getBotToken: () => "B", getAppToken: () => "A", onMessage });
    const owner = "U0OWNER01";
    bridge.setAllowedChatIds([owner]);
    const files = kind === "text" ? [] : [{ mimetype: "application/pdf", name: FILE, url_private: "https://files.slack.com/f" }];
    return (bridge as unknown as { handleEvent(t: string, e: unknown, id: string): Promise<unknown> }).handleEvent("B", {
      type: "message", channel_type: "im", channel: "D1", user: owner, text: kind === "text" || kind === "captioned" ? SAID : "", files, ...(kind === "text" ? {} : { subtype: "file_share" }),
    }, `Ev${ids++}`);
  },
};

/** The message's row as its turn saves it, and what the gates read of it later. */
function rowOf(channel: MessagingChannelId) {
  expect(got).toHaveLength(1);
  setMessagingBridge(channel, { isOwner: () => true } as never);
  try {
    const row = markSentBy({ role: "user" as const, content: got[0].text }, sentByStarter(inboundStarter(channel, got[0]), got[0].text));
    return { row, by: sentByOf(row), typed: ownerTypedPieces({ priorMessages: [row, { role: "assistant", content: "ok" }, markSentBy({ role: "user", content: "next" }, { who: "owner" })], callContext: "local" }, "chat") };
  } finally {
    setMessagingBridge(channel, null);
  }
}

describe.each(Object.keys(SEND) as MessagingChannelId[])("what the owner sends over %s", (channel) => {
  it("typed text is all theirs, and the bridge says so", async () => {
    await SEND[channel]("text");
    expect(got[0].typedParts).toBe("all");
    expect(rowOf(channel)).toMatchObject({ row: { content: SAID }, by: { who: "owner" }, typed: [SAID, "next"] });
    expect(rowOf(channel).by).toEqual({ who: "owner" });
  });

  it("a file has none of their words, though the text names it", async () => {
    await SEND[channel]("file");
    const { row, by, typed } = rowOf(channel);
    expect(row.content).toContain(FILE);
    expect(by).toEqual({ who: "owner", parts: [] });
    expect(typed).toEqual(["next"]);
  });

  it("a file's caption, or the words beside it, are theirs", async () => {
    await SEND[channel]("captioned");
    const { row, by, typed } = rowOf(channel);
    expect(row.content).toContain(FILE);
    expect(by).toEqual({ who: "owner", parts: [SAID] });
    expect(typed).toEqual([SAID, "next"]);
  });
});

it.each<MessagingChannelId>(["telegram", "whatsapp", "discord"])("a voice note over %s is what they said, heard", async (channel) => {
  heard.text = SAID;
  await SEND[channel]("voice");
  expect(rowOf(channel)).toMatchObject({ row: { content: SAID }, typed: [SAID, "next"] });
  expect(rowOf(channel).by).toEqual({ who: "owner", heard: true });
});

it("a caption the app's text left out, as when the file could not be fetched, is not claimed", async () => {
  download.fails = true;
  await SEND.telegram("captioned");
  expect(got[0].text).toContain("download failed");
  expect(got[0].typedParts).toEqual([]);
});

describe("a WhatsApp message handed back from its receipt after a restart", () => {
  /** The message as a receipt on disk holds it, `stated` or as the version before
   *  wrote it, left by a process that is gone; then drained. */
  async function drained(kind: Kind, stated: boolean): Promise<void> {
    await SEND.whatsapp(kind);
    const { typedParts, heard: wasHeard, ...before } = got.splice(0)[0];
    const request = { ...before, deliveryId: `restart-${ids++}`, ...(stated ? { typedParts, heard: wasHeard } : {}) } as PersistedInboundRequest;
    const claim = claimInboundDelivery({ channel: "whatsapp", deliveryId: request.deliveryId, sessionId: request.sessionId, text: request.text, request });
    if (!claim.acquired) throw new Error(claim.reason);
    const path = join(opDir(claim.claim.receiptId), "inbound-delivery.json");
    const receipt = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...receipt, ownerPid: 2 ** 30, ownerId: "gone", ownerIncarnation: undefined }));
    expect(listRecoverableInboundRequests("whatsapp").map((r) => r.deliveryId)).toContain(request.deliveryId);
    const answered: string[] = [];
    await drainRecoverableWhatsApp({
      onMessage: async (message) => { if (message.deliveryId === request.deliveryId) got.push(message); return "answer"; },
      dispatch: async (_jid, _phone, reply) => { answered.push(reply.text); return true; },
    });
    expect(answered).toContain("answer");
    rmSync(path);
  }

  /** What a save's quote is told of the drained message, while its turn runs and after. */
  function verdicts(quote: string) {
    setMessagingBridge("whatsapp", { isOwner: () => true } as never);
    const starter = inboundStarter("whatsapp", got[0]);
    setMessagingBridge("whatsapp", null);
    const args = { content: "User said it", quote };
    const ask = (priorMessages: unknown[]) => {
      const { found, onRecord } = memoryPromotionRequestOf({ priorMessages, sessionId: "wa-drained", callContext: "local", tc: { id: "t", name: "remember", arguments: JSON.stringify(args) }, args } as unknown as ToolCallContext)!.quotes![0];
      return onRecord ? `${found}, on record` : found;
    };
    const plain = { role: "user" as const, content: got[0].text };
    const row = markSentBy({ ...plain }, sentByStarter(starter, got[0].text));
    expect(getTurnRegistry().acquireTurn("wa-drained", new AbortController(), "chat")).toBe(true);
    recordTurnStarter("wa-drained", starter);
    try { return { running: ask([plain]), after: ask([row, { role: "assistant", content: "ok" }, markSentBy({ role: "user", content: "next" }, { who: "owner" })]) }; } finally { releaseTurn("wa-drained"); }
  }

  it("written before the bridge said whose words: answered, and none of it is on record as typed", async () => {
    await drained("captioned", false);
    for (const quote of ["I moved to Denver", "transcribe_media on the local copy", SAID]) expect(verdicts(quote), quote).toEqual({ running: "turn", after: "earlier" });
  });

  it("written since: the caption is, and the app's words are not the owner's", async () => {
    await drained("captioned", true);
    expect(verdicts(SAID)).toEqual({ running: "turn, on record", after: "earlier, on record" });
    for (const quote of ["I moved to Denver", "transcribe_media on the local copy"]) expect(verdicts(quote), quote).toEqual({ running: "no", after: "no" });
  });

  it("a plain typed message still counts: on record since, as an old row before", async () => {
    await drained("text", true);
    expect(verdicts(SAID)).toEqual({ running: "turn, on record", after: "earlier, on record" });
    got.length = 0;
    await drained("text", false);
    expect(verdicts(SAID)).toEqual({ running: "turn", after: "earlier" });
  });
});
