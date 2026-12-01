/**
 * The user's rooms: a room is a chat in which the user and some of their
 * personal agents talk together (rooms/room-turn.ts runs it). This file is the
 * one record of which chat is a room, who is in it, and how many times the
 * agents may pass the word among themselves before it comes back to the user.
 *
 * Kept beside the transcript, not in it, as an agent's chat binding is
 * (session/agent-binding.ts): a turn rewrites the session log from the copy it
 * loaded, so a field written into the log would be lost.
 */
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore, type JsonStore } from "../util/json-store.js";

export interface Room {
  id: string;
  /** The chat the room is. */
  chatId: string;
  title: string;
  /** Personal agent ids, in the order they joined. */
  members: string[];
  /** Times one agent may @address another before the room hands back to the user. */
  hopLimit: number;
  createdAt: number;
  updatedAt: number;
}

export const DEFAULT_HOP_LIMIT = 3;
export const MAX_HOP_LIMIT = 10;

interface RoomFile extends Record<string, unknown> {
  rooms: Room[];
}

export function createRoomStore(file: string | (() => string)) {
  const store: JsonStore<RoomFile> = createJsonStore<RoomFile>(file, { defaults: () => ({ rooms: [] }) });
  const list = (): Room[] => store.load().rooms;
  const change = (id: string, fn: (room: Room) => void): Room | null => store.mutate((draft) => {
    const room = draft.rooms.find((r) => r.id === id);
    if (!room) return null;
    fn(room);
    room.updatedAt = Date.now();
    return { ...room, members: [...room.members] };
  });
  return {
    list,
    get: (id: string): Room | null => list().find((r) => r.id === id) ?? null,
    /** The room a chat is, or null for any other chat. */
    ofChat: (chatId: string): Room | null => list().find((r) => r.chatId === chatId) ?? null,
    create(input: { chatId: string; title: string; members: string[]; hopLimit?: number }): Room {
      const now = Date.now();
      const room: Room = {
        id: `room-${randomBytes(5).toString("hex")}`,
        chatId: input.chatId,
        title: input.title,
        members: [...new Set(input.members)],
        hopLimit: input.hopLimit ?? DEFAULT_HOP_LIMIT,
        createdAt: now,
        updatedAt: now,
      };
      store.mutate((draft) => { draft.rooms.push(room); });
      return room;
    },
    update(id: string, patch: { title?: string; members?: string[]; hopLimit?: number }): Room | null {
      return change(id, (room) => {
        if (patch.title !== undefined) room.title = patch.title;
        if (patch.members !== undefined) room.members = [...new Set(patch.members)];
        if (patch.hopLimit !== undefined) room.hopLimit = patch.hopLimit;
      });
    },
    /** An agent @mentioned in the room joins it; false when it was already in. */
    join(id: string, agentId: string): boolean {
      let joined = false;
      change(id, (room) => { if (!room.members.includes(agentId)) { room.members.push(agentId); joined = true; } });
      return joined;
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
