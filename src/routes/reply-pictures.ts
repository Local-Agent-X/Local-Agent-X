/**
 * POST /api/chat/reply-picture { session, url } → { src }
 *
 * A reply that embeds a picture at a web address (`![](https://…)`, or a bare
 * address ending in a picture's extension). The page may load pictures only
 * from this app, so it asks here: the server fetches the picture, keeps a copy
 * (tools/shared/served-picture-copy.ts) and answers with the copy's served
 * address. The page shows a link until then, and for good when the answer is no.
 *
 * Which address is fetched is the whole of the safety here, and the page's
 * word is not it: the address must be in that chat's stored messages as
 * something the owner typed or a web search returned
 * (data-lineage/outside-addresses.ts).
 * An address the model wrote itself is never fetched.
 *
 * A picture whose copy is already kept is answered from the disk, whatever
 * the chat holds now: nothing is fetched, so nothing is said to anyone, and a
 * picture a reply once showed keeps showing after the chat is compacted.
 *
 * Operator only. Nothing is fetched for a chat that does not exist.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { RouteHandler, ServerContext } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { createLogger } from "../logger.js";
import { cameFromOutside } from "../data-lineage/outside-addresses.js";
import { awaitFinishingTurn } from "../session/turn-lock.js";
import { keepWebPicture, keptWebPicture, webAddress } from "../tools/shared/served-picture-copy.js";

const logger = createLogger("routes.reply-pictures");

/** The chats asked about last, as read: a reply with six pictures asks six
 *  times, and a long chat is a slow read. Reread once the chat has changed. */
const read = new Map<string, { updatedAt: number; messages: ChatCompletionMessageParam[] }>();
const CHATS_KEPT = 4;

function messagesOf(ctx: ServerContext, sessionId: string): ChatCompletionMessageParam[] | null {
  const meta = ctx.sessionStore.list().find((s) => s.id === sessionId);
  if (!meta) return null;
  const kept = read.get(sessionId);
  if (kept && kept.updatedAt === meta.updatedAt) return kept.messages;
  const session = ctx.sessionStore.load(sessionId);
  if (!session) return null;
  read.delete(sessionId);
  read.set(sessionId, { updatedAt: meta.updatedAt, messages: session.messages });
  for (const oldest of read.keys()) { if (read.size <= CHATS_KEPT) break; read.delete(oldest); }
  return session.messages;
}

const hostOf = (address: string): string => { try { return new URL(address).host; } catch { return "?"; } };

export const handleReplyPictureRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== "/api/chat/reply-picture" || method !== "POST") return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role !== "operator") { json(403, { error: "Only the operator's chat shows pictures from the web." }); return true; }

  const body = await safeParseBody(req);
  const written = typeof body?.url === "string" ? body.url : "";
  const sessionId = typeof body?.session === "string" ? body.session : "";
  const address = webAddress(written);
  if (!address || !sessionId) { json(400, { error: "Name a chat and a web address." }); return true; }
  const kept = keptWebPicture(address);
  if (kept) { json(200, { src: kept }); return true; }

  // A turn that has answered and is saving: its rows are the ones that say
  // where the reply's addresses came from.
  await awaitFinishingTurn(sessionId);
  await ctx.flushSession(sessionId);
  const messages = messagesOf(ctx, sessionId);
  if (!messages || !cameFromOutside(messages, written)) {
    json(404, { error: "This address is not one the chat was given, so the picture is not fetched." });
    return true;
  }
  try {
    const src = await keepWebPicture(address);
    json(200, { src });
  } catch (e) {
    logger.info(`[reply-picture] ${hostOf(address)}: ${e instanceof Error ? e.message : String(e)}`);
    json(502, { error: "The picture could not be fetched." });
  }
  return true;
};
