/**
 * How the user arranged the sidebar: the order they dragged its lists into
 * (their projects, their code folders, the chats in each) and the chats and
 * projects they pinned, one list in one order. Kept on this computer in `<data dir>/sidebar-order.json`, one list of
 * ids per sidebar list (public/js/sidebar-order.js names them and draws by
 * them) and one of the pinned chats (public/js/sidebar-pins.js). Every desktop
 * window and the paired phone show these, and change them through one route
 * (routes/settings/preferences.ts).
 *
 * A change says what was done, never how a whole list now looks to the sender:
 * a row was moved after another, a chat was pinned or unpinned. So two devices
 * that change something at once both get it.
 *
 * A list with no entry keeps the order it always had, the latest first. Ids
 * are never checked against what exists: one of nothing draws nothing. A
 * deleted chat is taken out as it is deleted (session/remove.ts).
 *
 * Nobody but the user can give these back, so a damaged file never costs them:
 * the last good copy is read instead (util/json-store.ts keepsLastGood).
 */
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore } from "../util/json-store.js";

export type SidebarOrder = Record<string, string[]>;

/** A row put right after another of its list, or first (`after` null). */
interface RowMove { id: string; after: string | null }

/** The lists that can be ordered; `in:<project id>` is the chats of one project or code folder. */
const LIST_NAME = /^(projects|code-folders|chats|pinned-chats|no-folder|apps|in:[\w-]{1,80})$/;
const MAX_IDS = 5000;
const MAX_ID_CHARS = 200;

/** `unpinned`: chats unpinned or deleted since pins are kept here, the last one
 *  last, which a window's own old pins do not bring back (adoptChatPins). */
type Kept = { lists: SidebarOrder; pins: string[]; unpinned: string[] };

const store = createJsonStore<Kept>(() => join(getLaxDir(), "sidebar-order.json"), {
  defaults: () => ({ lists: {}, pins: [], unpinned: [] }),
  caps: { unpinned: MAX_IDS },
  upgrade: keptIn,
  keepsLastGood: true,
});

/** What of a file can be used: one list or id that is not one is left out, and the rest kept. */
function keptIn(parsed: unknown): unknown {
  const { lists = {}, pins = [], unpinned = [] } = (parsed ?? []) as Partial<Record<keyof Kept, unknown>>;
  const isRecord = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isRecord(parsed) || !isRecord(lists) || !Array.isArray(pins) || !Array.isArray(unpinned)) throw new Error("not the sidebar's order and pins");
  return {
    lists: Object.fromEntries(Object.entries(lists).filter(([list, ids]) => LIST_NAME.test(list) && isIdList(ids))),
    pins: pins.filter(isId),
    unpinned: unpinned.filter(isId),
  };
}

export function sidebarOrder(): SidebarOrder {
  return store.load().lists;
}

/** The pinned chats and projects (projectPin), the last one pinned last. */
export function pinnedChats(): string[] {
  return store.load().pins;
}

const isId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS;
const isIdList = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length <= MAX_IDS && ids.every(isId);

function isMoveWithin(move: unknown, ids: string[]): move is RowMove {
  if (typeof move !== "object" || move === null) return false;
  const { id, after } = move as Partial<Record<keyof RowMove, unknown>>;
  return isId(id) && ids.includes(id) && (after === null || (isId(after) && after !== id && ids.includes(after)));
}

/** `saved` with one row moved. `shown` is the whole list as the sender sees it
 *  after the move: its rows that were never saved go on top, where they were
 *  drawn, and a saved row the sender does not know of stays where it is. */
function withRowMoved(saved: string[], shown: string[], { id, after }: RowMove): string[] {
  const known = new Set(saved);
  const rows = [...shown.filter((row) => !known.has(row)), ...saved].filter((row) => row !== id);
  rows.splice(after === null ? 0 : rows.indexOf(after) + 1, 0, id);
  return rows;
}

/** Save one list's order, or give it back its usual one with no ids. With
 *  `move`, only that move is made to the order saved; `ids`, the list as the
 *  sender sees it, is the order when none was saved. Returns why it was
 *  refused, or null. */
export function saveSidebarOrder(list: unknown, ids: unknown, move?: unknown): string | null {
  if (typeof list !== "string" || !LIST_NAME.test(list)) return "list must name one of the sidebar's lists";
  if (!isIdList(ids)) return "ids must be the ids of the list's rows, in order";
  const shown = [...new Set(ids)];
  if (move !== undefined && !isMoveWithin(move, shown)) return "move must name a row of the list, and the row it now follows or null";
  return store.mutate((draft) => {
    const saved = draft.lists[list];
    const next = move && saved ? withRowMoved(saved, shown, move as RowMove) : shown;
    if (next.length > MAX_IDS) return "this list is too long to keep in an order of its own";
    if (next.length === 0) delete draft.lists[list];
    else draft.lists[list] = next;
    return null;
  });
}

/** A project as the pins and the pinned list's order name it, beside chats' own
 *  ids. An app from before projects could be pinned keeps it and draws nothing for it. */
const PROJECT_PIN = /^project:proj-[A-Za-z0-9_-]+$/;
export function projectPin(projectId: string): string {
  return `project:${projectId}`;
}

/** Pin a chat or a project, or unpin it. Returns why it was refused, or null. */
export function setChatPinned(id: unknown, pinned: unknown): string | null {
  if (!isId(id) || (id.startsWith("project:") && !PROJECT_PIN.test(id))) return "pin must be a chat's id, or project: and a project's id";
  if (typeof pinned !== "boolean") return "pinned must be true or false";
  return store.mutate((draft) => {
    if (pinned && !draft.pins.includes(id)) {
      if (draft.pins.length >= MAX_IDS) return "too many chats are pinned";
      draft.pins.push(id);
    }
    if (pinned) draft.unpinned = draft.unpinned.filter((other) => other !== id);
    else dropPin(draft, id);
    return null;
  });
}

function dropPin(draft: Kept, id: string): void {
  draft.pins = draft.pins.filter((other) => other !== id);
  draft.unpinned = [...draft.unpinned.filter((other) => other !== id), id];
}

/** Take in the pins a window kept for itself, from before they were kept here:
 *  added to those here, but for a chat unpinned here since. Returns why they
 *  were refused, or null. */
export function adoptChatPins(ids: unknown): string | null {
  if (!isIdList(ids)) return "adoptPins must be chats' ids";
  return store.mutate((draft) => {
    const unpinned = new Set(draft.unpinned);
    const pins = [...new Set([...draft.pins, ...ids.filter((id) => !unpinned.has(id))])];
    if (pins.length > MAX_IDS) return "too many chats are pinned";
    draft.pins = pins;
    return null;
  });
}

/** A chat, or a pinned project, was deleted or erased: it leaves the pins and every list. */
export function forgetSidebarChat(id: string): void {
  const { pins, lists } = store.load();
  const isPinned = pins.includes(id);
  const holding = Object.keys(lists).filter((list) => lists[list].includes(id));
  if (!isPinned && holding.length === 0) return;
  store.mutate((draft) => {
    if (isPinned) dropPin(draft, id);
    for (const list of holding) {
      draft.lists[list] = draft.lists[list].filter((other) => other !== id);
      if (draft.lists[list].length === 0) delete draft.lists[list];
    }
  });
}
