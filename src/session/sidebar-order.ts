/**
 * The order the user dragged the sidebar's lists into: their projects, their
 * code folders, and the chats in each. Kept on this computer in
 * `<data dir>/sidebar-order.json`, one list of ids per sidebar list
 * (public/js/sidebar-order.js names them and draws by them).
 *
 * A list with no entry keeps the order it always had, the latest first. Ids
 * are never checked against what exists: a deleted chat's id draws nothing,
 * and the list's next save leaves it out.
 */
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore } from "../util/json-store.js";

export type SidebarOrder = Record<string, string[]>;

/** The lists that can be ordered; `in:<project id>` is the chats of one project or code folder. */
const LIST_NAME = /^(projects|code-folders|chats|pinned-chats|no-folder|apps|in:[\w-]{1,80})$/;
const MAX_IDS = 5000;
const MAX_ID_CHARS = 200;

const store = createJsonStore<{ lists: SidebarOrder }>(() => join(getLaxDir(), "sidebar-order.json"), { defaults: () => ({ lists: {} }) });

export function sidebarOrder(): SidebarOrder {
  return store.load().lists;
}

/** Save one list's order, or give it back its usual one with no ids. Returns
 *  why it was refused, or null. */
export function saveSidebarOrder(list: unknown, ids: unknown): string | null {
  if (typeof list !== "string" || !LIST_NAME.test(list)) return "list must name one of the sidebar's lists";
  if (!Array.isArray(ids) || ids.length > MAX_IDS || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS)) {
    return "ids must be the ids of the list's rows, in order";
  }
  store.mutate((draft) => {
    if (ids.length === 0) delete draft.lists[list];
    else draft.lists[list] = [...new Set(ids as string[])];
  });
  return null;
}
