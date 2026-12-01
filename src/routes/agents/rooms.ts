// The user's rooms (rooms/room-store.ts): list, make, change and remove one.
// A room is a chat, so making one makes its chat; removing one leaves the chat
// as an ordinary chat. Only the user writes here. Every write tells the open
// tabs (`settings_changed {rooms}`), which re-read the list.
import { randomBytes } from "node:crypto";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { listPersonalAgents } from "../../agents/personal.js";
import { roomStore, DEFAULT_HOP_LIMIT, MAX_HOP_LIMIT, type Room } from "../../rooms/room-store.js";

const BASE = "/api/rooms";
const TITLE_MAX = 80;
export const ROOMS_CHANGED_FRAME = { type: "settings_changed", settings: { rooms: true } } as const;

/** The parts of a request body a room may take, or what is wrong with them. */
function readRoomBody(body: Record<string, unknown>, creating: boolean): { title?: string; members?: string[]; hopLimit?: number } | { error: string } {
  const out: { title?: string; members?: string[]; hopLimit?: number } = {};
  if (body.title !== undefined || creating) {
    const title = typeof body.title === "string" ? body.title.trim().replace(/^#\s*/, "") : "";
    if (!title) return { error: "A room needs a name" };
    if (title.length > TITLE_MAX) return { error: `Keep the name under ${TITLE_MAX} characters` };
    out.title = title;
  }
  if (body.members !== undefined || creating) {
    const known = new Set(listPersonalAgents().map((agent) => agent.id));
    const members = Array.isArray(body.members) ? body.members.filter((m): m is string => typeof m === "string") : [];
    const unknown = members.filter((m) => !known.has(m));
    if (unknown.length > 0) return { error: `Not one of your agents: ${unknown.join(", ")}` };
    if (creating && members.length === 0) return { error: "Pick at least one agent for the room" };
    out.members = members;
  }
  if (body.hopLimit !== undefined) {
    const hops = Number(body.hopLimit);
    if (!Number.isInteger(hops) || hops < 0 || hops > MAX_HOP_LIMIT) return { error: `The hand-off limit is a whole number from 0 to ${MAX_HOP_LIMIT}` };
    out.hopLimit = hops;
  }
  return out;
}

export const handleRoomRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const rooms = roomStore();
  if (method === "GET" && url.pathname === BASE) {
    json(200, { rooms: rooms.list() });
    return true;
  }
  const id = url.pathname.startsWith(`${BASE}/`) ? decodeURIComponent(url.pathname.slice(BASE.length + 1)) : null;
  const creating = method === "POST" && id === null;
  const changing = (method === "PATCH" || method === "DELETE") && id !== null && !id.includes("/");
  if (!creating && !changing) return false;
  if (role === "agent") { json(403, { error: "Only the user can make, change or remove a room" }); return true; }

  if (method === "DELETE") {
    const removed = rooms.remove(id!);
    if (removed) ctx.broadcastAll(ROOMS_CHANGED_FRAME);
    json(removed ? 200 : 404, removed ? { ok: true } : { error: "No such room" });
    return true;
  }
  const body = await safeParseBody(req) as Record<string, unknown> | null;
  if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
  const parsed = readRoomBody(body, creating);
  if ("error" in parsed) { json(400, { error: parsed.error }); return true; }

  let room: Room | null;
  if (creating) {
    // An ordinary chat id, so the room is a chat everywhere a chat is (search, the phone, memory).
    const chatId = `chat-${randomBytes(8).toString("hex")}`;
    const now = Date.now();
    await ctx.saveSession({ id: chatId, title: `# ${parsed.title!}`, messages: [], createdAt: now, updatedAt: now });
    room = rooms.create({ chatId, title: parsed.title!, members: parsed.members!, hopLimit: parsed.hopLimit ?? DEFAULT_HOP_LIMIT });
    ctx.broadcastAll({ type: "chat_list_changed", at: now });
  } else {
    room = rooms.update(id!, parsed);
    if (!room) { json(404, { error: "No such room" }); return true; }
  }
  ctx.broadcastAll(ROOMS_CHANGED_FRAME);
  json(200, { room });
  return true;
};
