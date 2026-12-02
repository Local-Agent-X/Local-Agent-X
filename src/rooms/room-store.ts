/**
 * The user's rooms: a room is a chat in which the user and some of their
 * personal agents work together (rooms/room-turn.ts runs the @mention path,
 * rooms/room-lead.ts the goal the user's main agent leads). This file is the
 * one record of which chat is a room, its goal, who is in it (the user's
 * agents, and the temporary helpers the lead brought in from the role
 * templates), how many times the agents may pass the word among themselves
 * before it comes back to the user, and what the room's runs may spend a day.
 *
 * It also counts, across rooms, how often each role was brought in as a
 * helper: a role the user keeps needing is worth keeping as an agent.
 *
 * Kept beside the transcript, not in it, as an agent's chat binding is
 * (session/agent-binding.ts): a turn rewrites the session log from the copy it
 * loaded, so a field written into the log would be lost.
 */
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore, type JsonStore } from "../util/json-store.js";

/** A role template brought into one room for its goal (agent-store/template-defaults.ts). */
export interface RoomHelper {
  id: string;
  /** What the room calls it ("Researcher", "Label designer"). */
  name: string;
  /** The role template it runs as. */
  roleId: string;
  /** What the lead brought it in for. */
  job: string;
  addedAt: number;
  /** Runs it made in this room. */
  runs: number;
}

export interface Room {
  id: string;
  /** The chat the room is. */
  chatId: string;
  title: string;
  /** What the room is working toward; empty for a room that only answers @mentions. */
  goal: string;
  /** Personal agent ids, in the order they joined. */
  members: string[];
  helpers: RoomHelper[];
  /** Times one agent may @address another before the room hands back to the user. */
  hopLimit: number;
  /** Tokens the runs this room starts (its agents' and helpers') may use in a day. */
  dailyTokenCap: number;
  /** What they used today (`day` is the local date, YYYY-MM-DD). */
  usage: { day: string; tokens: number };
  createdAt: number;
  updatedAt: number;
}

export const DEFAULT_HOP_LIMIT = 3;
export const MAX_HOP_LIMIT = 10;
export const DEFAULT_DAILY_TOKEN_CAP = 1_000_000;
/** A role brought into this many rooms is suggested as an agent of the user's own. */
export const KEEP_SUGGESTED_AFTER = 3;

interface RoomFile extends Record<string, unknown> {
  rooms: Room[];
  /** Role template id → the rooms it was brought into as a helper. */
  roleUses: Record<string, string[]>;
}

export const roomDay = (now = new Date()): string =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

/** A record as stored by an earlier version, with what it lacks filled in. */
function normalized(room: Partial<Room> & Pick<Room, "id" | "chatId" | "title" | "members">): Room {
  return {
    goal: "",
    helpers: [],
    hopLimit: DEFAULT_HOP_LIMIT,
    dailyTokenCap: DEFAULT_DAILY_TOKEN_CAP,
    usage: { day: "", tokens: 0 },
    createdAt: 0,
    updatedAt: 0,
    ...room,
  };
}

const copy = (room: Room): Room => ({ ...room, members: [...room.members], helpers: room.helpers.map((h) => ({ ...h })), usage: { ...room.usage } });

export function createRoomStore(file: string | (() => string)) {
  const store: JsonStore<RoomFile> = createJsonStore<RoomFile>(file, { defaults: () => ({ rooms: [], roleUses: {} }) });
  const list = (): Room[] => store.load().rooms.map(normalized);
  const change = <R>(id: string, fn: (room: Room, file: RoomFile) => R): R | null => store.mutate((draft) => {
    const at = draft.rooms.findIndex((r) => r.id === id);
    if (at === -1) return null;
    const room = normalized(draft.rooms[at]);
    const out = fn(room, draft);
    room.updatedAt = Date.now();
    draft.rooms[at] = room;
    return out;
  });
  return {
    list,
    get: (id: string): Room | null => list().find((r) => r.id === id) ?? null,
    /** The room a chat is, or null for any other chat. */
    ofChat: (chatId: string): Room | null => list().find((r) => r.chatId === chatId) ?? null,
    create(input: { chatId: string; title: string; members: string[]; goal?: string; hopLimit?: number; dailyTokenCap?: number }): Room {
      const now = Date.now();
      const room = normalized({
        id: `room-${randomBytes(5).toString("hex")}`,
        chatId: input.chatId,
        title: input.title,
        goal: input.goal ?? "",
        members: [...new Set(input.members)],
        hopLimit: input.hopLimit ?? DEFAULT_HOP_LIMIT,
        dailyTokenCap: input.dailyTokenCap ?? DEFAULT_DAILY_TOKEN_CAP,
        createdAt: now,
        updatedAt: now,
      });
      store.mutate((draft) => { draft.rooms.push(room); });
      return room;
    },
    update(id: string, patch: { title?: string; goal?: string; members?: string[]; hopLimit?: number; dailyTokenCap?: number }): Room | null {
      return change(id, (room) => {
        if (patch.title !== undefined) room.title = patch.title;
        if (patch.goal !== undefined) room.goal = patch.goal;
        if (patch.members !== undefined) room.members = [...new Set(patch.members)];
        if (patch.hopLimit !== undefined) room.hopLimit = patch.hopLimit;
        if (patch.dailyTokenCap !== undefined) room.dailyTokenCap = patch.dailyTokenCap;
        return copy(room);
      });
    },
    /** An agent @mentioned in the room joins it; false when it was already in. */
    join(id: string, agentId: string): boolean {
      return change(id, (room) => {
        if (room.members.includes(agentId)) return false;
        room.members.push(agentId);
        return true;
      }) ?? false;
    },
    /** A role brought in for the room's goal; counted toward that role's uses across rooms. */
    addHelper(id: string, input: { name: string; roleId: string; job: string }): RoomHelper | null {
      return change(id, (room, file) => {
        const helper: RoomHelper = { id: `helper-${randomBytes(4).toString("hex")}`, ...input, addedAt: Date.now(), runs: 0 };
        room.helpers.push(helper);
        file.roleUses ??= {};
        const uses = file.roleUses[input.roleId] ?? [];
        if (!uses.includes(id)) file.roleUses[input.roleId] = [...uses, id];
        return { ...helper };
      });
    },
    /** A helper the user kept as an agent of their own leaves the helpers (it joins as a member). */
    removeHelper(id: string, helperId: string): RoomHelper | null {
      return change(id, (room) => {
        const helper = room.helpers.find((h) => h.id === helperId) ?? null;
        room.helpers = room.helpers.filter((h) => h.id !== helperId);
        return helper;
      });
    },
    /** How many rooms a role was brought into. */
    roleUseCount(roleId: string): number {
      return store.load().roleUses?.[roleId]?.length ?? 0;
    },
    /** Tokens the room's runs used today. */
    tokensToday(id: string): number {
      const room = list().find((r) => r.id === id);
      return room && room.usage.day === roomDay() ? room.usage.tokens : 0;
    },
    /** A run the room started ended: count what it used (and the helper's run). */
    recordRun(id: string, tokens: number, helperId?: string): void {
      change(id, (room) => {
        const day = roomDay();
        room.usage = { day, tokens: (room.usage.day === day ? room.usage.tokens : 0) + Math.max(0, tokens) };
        const helper = helperId ? room.helpers.find((h) => h.id === helperId) : undefined;
        if (helper) helper.runs++;
      });
    },
    /** A deleted agent leaves every room it was in. */
    leaveAll(agentId: string): void {
      if (!list().some((r) => r.members.includes(agentId))) return;
      store.mutate((draft) => { for (const room of draft.rooms) room.members = room.members.filter((m) => m !== agentId); });
    },
    /** The room is gone; its chat stays, as an ordinary chat. */
    remove(id: string): boolean {
      return store.mutate((draft) => {
        const before = draft.rooms.length;
        draft.rooms = draft.rooms.filter((r) => r.id !== id);
        return draft.rooms.length !== before;
      });
    },
  };
}

export type RoomStore = ReturnType<typeof createRoomStore>;

let instance: RoomStore | null = null;

/** The rooms under the LAX data dir. */
export function roomStore(): RoomStore {
  instance ??= createRoomStore(() => join(getLaxDir(), "rooms.json"));
  return instance;
}

/** Test-only: point the rooms at another file, or back at the data dir. */
export function _setRoomStoreForTest(store: RoomStore | null): void {
  instance = store;
}
