// The threads a peer holds in the user's chat list, and the cap on them.
//
// An `ask` with no thread starts a new one, and a model calling `ask` often
// names none, so a cap that refused every new thread would shut a peer out
// until the user deleted its chats by hand. Instead a new thread past the cap
// takes the place of the peer's longest-idle threads that may go: they leave
// the chat list the way the user's Delete takes a chat off it
// (session/remove.ts removeChatFromLists), their transcripts kept, and one the
// peer continues by name comes back.
//
// A thread may go only when no turn is running in it and it has been idle for
// at least the floor (PEER_TURN_LIMITS.threadKeepDays). A thread that holds a
// tool call, where the agent acted or asked the user about acting (a card is
// for a tool call, and the call is kept whichever way it was answered), is one
// the user must be able to find, so it keeps a longer floor
// (PEER_TURN_LIMITS.actedThreadKeepDays): most asks to do something use a
// tool, and a thread that never left would wall a peer out for good once the
// cap was reached. Past both, the activity log still lists it (the serving
// panel). When too few may go, the new thread is refused: the peer continues
// one of its threads by name, or the user removes some of them here. The
// serving panel shows the count (peerThreadsHeld).
import { createLogger } from "../logger.js";
import type { SessionMetadata } from "../memory/session-metadata-cache.js";
import type { ServerContext } from "../server-context.js";
import { isListedChat, removeChatFromLists } from "../session/remove.js";
import { hasActiveTurn } from "../session/turn-lock.js";
import type { ServePeer } from "./config.js";
import { peerSessionPrefix } from "./peer-session.js";

const logger = createLogger("mcp-serve");

/** The peer's threads in the chat list, longest idle first. */
export function peerThreadsHeld(ctx: Pick<ServerContext, "sessionStore">, peer: Pick<ServePeer, "id">): SessionMetadata[] {
  const prefix = peerSessionPrefix(peer);
  return ctx.sessionStore.list()
    .filter((s) => s.id.startsWith(prefix) && isListedChat(s))
    .sort((a, b) => a.updatedAt - b.updatedAt);
}

type Row = { role?: unknown; tool_calls?: unknown };

function holdsToolCall(messages: readonly Row[] | undefined): boolean {
  return (messages ?? []).some((m) => m.role === "tool" || (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0));
}

/** Whether a thread's transcript holds a tool call, by thread and its last
 *  update, so a transcript is read again only once it has changed. */
const acted = new Map<string, { updatedAt: number; acted: boolean }>();

function threadActed(ctx: Pick<ServerContext, "sessionStore">, thread: SessionMetadata): boolean {
  const known = acted.get(thread.id);
  if (known && known.updatedAt === thread.updatedAt) return known.acted;
  // A transcript that cannot be read is kept: nothing says it may go.
  let did = true;
  try {
    const session = ctx.sessionStore.load(thread.id);
    did = !session || holdsToolCall(session.messages as readonly Row[] | undefined);
  } catch { /* kept */ }
  acted.set(thread.id, { updatedAt: thread.updatedAt, acted: did });
  return did;
}

export interface PeerThreadLimits {
  /** Threads one peer may hold in the chat list. */
  cap: number;
  /** How long a thread stays in the list, idle, before it may go. */
  keepMs: number;
  /** How long a thread that holds a tool call stays, idle, before it may go. */
  actedKeepMs: number;
}

/** The threads to take off the chat list so `sessionId` fits under the cap:
 *  none when it is a thread the peer holds or there is room; otherwise the
 *  longest-idle threads that may go; null when too few may go. `inFlight` is
 *  the threads the peer's running turns are in (peer-tasks.ts
 *  peerTaskSessions): a new one counts before its turn saves it, so two new
 *  threads asked for together cannot both take the last place. */
export function peerThreadsToMakeRoom(
  ctx: Pick<ServerContext, "sessionStore">, peer: Pick<ServePeer, "id">, sessionId: string, limits: PeerThreadLimits,
  inFlight: readonly string[] = [], now = Date.now(),
): string[] | null {
  const held = peerThreadsHeld(ctx, peer);
  if (held.some((s) => s.id === sessionId) || inFlight.includes(sessionId)) return [];
  const unsaved = new Set(inFlight.filter((id) => !held.some((s) => s.id === id))).size;
  const over = held.length + unsaved - limits.cap + 1;
  if (over <= 0) return [];
  const mayGo: string[] = [];
  for (const thread of held) {
    const idle = now - thread.updatedAt;
    // Longest idle first: once one is inside the floor, every later one is.
    if (idle < limits.keepMs) break;
    if (hasActiveTurn(thread.id)) continue;
    if (idle < limits.actedKeepMs && threadActed(ctx, thread)) continue;
    mayGo.push(thread.id);
    if (mayGo.length === over) return mayGo;
  }
  return null;
}

/** Take these threads off the chat list and tell open tabs the list changed.
 *  Never throws: a thread that could not be taken off stays listed. */
export async function evictIdlePeerThreads(ctx: ServerContext, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  for (const id of ids) {
    try {
      await removeChatFromLists(ctx, id);
      // Off the list, it is never checked again unless the peer brings it back.
      acted.delete(id);
    } catch (e) {
      logger.warn(`[mcp-serve] could not take an idle peer thread off the chat list: ${(e as Error).message}`);
    }
  }
  try {
    ctx.broadcastAll({ type: "chat_list_changed", at: Date.now() });
  } catch (e) {
    logger.warn(`[mcp-serve] could not tell open tabs the chat list changed: ${(e as Error).message}`);
  }
}
