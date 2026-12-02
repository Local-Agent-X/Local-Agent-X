// The user's rooms (rooms/room-store.ts): list, make, change and remove one,
// and keep one of a room's helpers as an agent of the user's own. A room is a
// chat, so making one makes its chat; removing one leaves the chat as an
// ordinary chat. Only the user writes here. Every write tells the open tabs
// (`settings_changed {rooms}`), which re-read the list.
import { randomBytes } from "node:crypto";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { createPersonalAgent, listPersonalAgents, PersonalAgentError } from "../../agents/personal.js";
import { PERSONAL_AGENTS_CHANGED_FRAME } from "../../agents/personal-agent-save.js";
import { AgentTemplateStore } from "../../agent-store/index.js";
import { roomStore, DEFAULT_HOP_LIMIT, MAX_HOP_LIMIT, type Room } from "../../rooms/room-store.js";
import type { ServerContext } from "../../server-context.js";

const BASE = "/api/rooms";
const TITLE_MAX = 80;
const GOAL_MAX = 2000;
/** The lowest daily token cap a room may have (a run takes tens of thousands). */
const CAP_MIN = 10_000;
export const ROOMS_CHANGED_FRAME = { type: "settings_changed", settings: { rooms: true } } as const;

/** The parts of a request body a room may take, or what is wrong with them. */
type RoomFields = { title?: string; goal?: string; members?: string[]; hopLimit?: number; dailyTokenCap?: number };

function readRoomBody(body: Record<string, unknown>, creating: boolean): RoomFields | { error: string } {
  const out: RoomFields = {};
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
    out.members = members;
  }
  if (body.goal !== undefined) {
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    if (goal.length > GOAL_MAX) return { error: `Keep the goal under ${GOAL_MAX} characters` };
    out.goal = goal;
  }
  // A room needs something to do: a goal its lead works toward, or agents to talk to.
  if (creating && !out.goal && (out.members ?? []).length === 0) return { error: "Give the room a goal, or pick at least one agent for it" };
  if (body.dailyTokenCap !== undefined) {
    const cap = Number(body.dailyTokenCap);
    if (!Number.isInteger(cap) || cap < CAP_MIN) return { error: `The daily cap is a whole number of tokens, at least ${CAP_MIN.toLocaleString("en-US")}` };
    out.dailyTokenCap = cap;
  }
  if (body.hopLimit !== undefined) {
    const hops = Number(body.hopLimit);
    if (!Number.isInteger(hops) || hops < 0 || hops > MAX_HOP_LIMIT) return { error: `The hand-off limit is a whole number from 0 to ${MAX_HOP_LIMIT}` };
    out.hopLimit = hops;
  }
  return out;
}

/** Keep one of a room's helpers as an agent of the user's own: its role's
 *  instructions, its job in the room, a chat of its own; it stays in the room
 *  as a member. Only the user's click gets here. */
async function keepHelper(ctx: ServerContext, room: Room, helperId: string): Promise<{ status: number; body: unknown }> {
  const helper = room.helpers.find((h) => h.id === helperId);
  if (!helper) return { status: 404, body: { error: "No such helper in this room" } };
  const role = AgentTemplateStore.getInstance().get(helper.roleId);
  const chatId = `chat-${randomBytes(8).toString("hex")}`;
  try {
    const agent = createPersonalAgent({ name: helper.name, job: helper.job, icon: role?.icon, instructions: role?.systemPrompt, chatId });
    const now = Date.now();
    await ctx.saveSession({ id: chatId, title: agent.name, messages: [], createdAt: now, updatedAt: now });
    roomStore().removeHelper(room.id, helper.id);
    roomStore().join(room.id, agent.id);
    ctx.broadcastAll({ type: "chat_list_changed", at: now });
    ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
    return { status: 200, body: { agent } };
  } catch (e) {
    if (e instanceof PersonalAgentError) return { status: e.status, body: { error: e.message } };
    throw e;
  }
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
  // POST /api/rooms/<id>/helpers/<helperId>/keep
  const keeping = method === "POST" && id !== null ? /^([^/]+)\/helpers\/([^/]+)\/keep$/.exec(id) : null;
  if (!creating && !changing && !keeping) return false;
  if (role === "agent") { json(403, { error: "Only the user can make, change or remove a room, or keep a helper" }); return true; }
  if (keeping) {
    const room = rooms.get(keeping[1]);
    if (!room) { json(404, { error: "No such room" }); return true; }
    const kept = await keepHelper(ctx, room, keeping[2]);
    if (kept.status === 200) ctx.broadcastAll(ROOMS_CHANGED_FRAME);
    json(kept.status, kept.body);
    return true;
  }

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
    room = rooms.create({ chatId, title: parsed.title!, goal: parsed.goal, members: parsed.members!, hopLimit: parsed.hopLimit ?? DEFAULT_HOP_LIMIT, ...(parsed.dailyTokenCap ? { dailyTokenCap: parsed.dailyTokenCap } : {}) });
    ctx.broadcastAll({ type: "chat_list_changed", at: now });
  } else {
    room = rooms.update(id!, parsed);
    if (!room) { json(404, { error: "No such room" }); return true; }
  }
  ctx.broadcastAll(ROOMS_CHANGED_FRAME);
  json(200, { room });
  return true;
};
