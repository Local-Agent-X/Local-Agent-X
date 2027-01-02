// The order the user gave the sidebar's lists: what the route saves, refuses
// and tells the open windows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { handlePreferencesRoutes } from "../src/routes/settings/preferences.js";
import type { ServerContext } from "../src/server-context.js";
import { eraseChat, eraseChatsErasedElsewhere, removeChatFromLists, type ChatRemovalDeps } from "../src/session/remove.js";
import type { Session } from "../src/types.js";

let dataDir = "";
let saved: string | undefined;
const broadcastAll = vi.fn();

beforeEach(() => {
  saved = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "lax-sidebar-order-"));
  process.env.LAX_DATA_DIR = dataDir;
  broadcastAll.mockClear();
});
afterEach(() => {
  if (saved === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = saved;
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method: string, body?: unknown) {
  const res = mockResponse();
  await handlePreferencesRoutes(method, new URL("http://127.0.0.1/api/sidebar/order"), mockJsonRequest(body ?? {}), res.res, { broadcastAll } as unknown as ServerContext, "operator");
  return { status: res.status, body: JSON.parse(res.body) };
}

describe("/api/sidebar/order", () => {
  it("keeps each list's order, and tells every window the whole of it", async () => {
    expect((await call("GET")).body).toEqual({ order: {}, pins: [], projectPins: true });
    await call("POST", { list: "code-folders", ids: ["b", "a"] });
    await call("POST", { list: "in:proj-x1-a2", ids: ["c2", "c1", "c2"] });
    const order = { "code-folders": ["b", "a"], "in:proj-x1-a2": ["c2", "c1"] };
    expect((await call("GET")).body).toEqual({ order, pins: [], projectPins: true });
    expect(broadcastAll).toHaveBeenLastCalledWith({ type: "settings_changed", settings: { sidebarOrder: order } });
  });

  it("gives a list its usual order back when it is saved with no ids, and leaves the others", async () => {
    await call("POST", { list: "chats", ids: ["b", "a"] });
    await call("POST", { list: "projects", ids: ["p"] });
    expect((await call("POST", { list: "chats", ids: [] })).body).toEqual({ order: { projects: ["p"] }, pins: [], projectPins: true });
  });

  it.each([
    ["a list the sidebar has not", { list: "elsewhere", ids: ["a"] }],
    ["a name that is an object's own", { list: "__proto__", ids: ["a"] }],
    ["no list", { ids: ["a"] }],
    ["ids that are not a list", { list: "chats", ids: "a" }],
    ["an id that is not text", { list: "chats", ids: [1] }],
    ["an empty id", { list: "chats", ids: [""] }],
    ["an id longer than any is", { list: "chats", ids: ["x".repeat(201)] }],
    ["more rows than a list has", { list: "chats", ids: Array.from({ length: 5001 }, (_, i) => `c${i}`) }],
    ["a move of a row the list has not", { list: "chats", ids: ["a", "b"], move: { id: "c", after: "a" } }],
    ["a move after a row the list has not", { list: "chats", ids: ["a", "b"], move: { id: "a", after: "c" } }],
    ["a move after itself", { list: "chats", ids: ["a", "b"], move: { id: "a", after: "a" } }],
    ["a move that says no place", { list: "chats", ids: ["a", "b"], move: { id: "a" } }],
    ["a move that is no move", { list: "chats", ids: ["a", "b"], move: "a" }],
    ["a pin that is no id", { pin: 7, pinned: true }],
    ["a pin that names no project", { pin: "project:", pinned: true }],
    ["a pin of a project by a path", { pin: "project:proj-a/../b", pinned: true }],
    ["a pin that says neither on nor off", { pin: "a" }],
    ["pins to take in that are not ids", { adoptPins: ["a", 1] }],
  ])("refuses %s and saves nothing", async (_label, body) => {
    expect((await call("POST", body)).status).toBe(400);
    expect((await call("GET")).body).toEqual({ order: {}, pins: [], projectPins: true });
    expect(broadcastAll).not.toHaveBeenCalled();
  });
});

const orderOf = async (list: string) => (await call("GET")).body.order[list];

describe("a move of one row", () => {
  it("is the whole order when none was saved", async () => {
    await call("POST", { list: "chats", ids: ["c", "a", "b"], move: { id: "c", after: null } });
    expect(await orderOf("chats")).toEqual(["c", "a", "b"]);
  });

  it("made on the phone and on the desktop at once, from the same list, both stand", async () => {
    await call("POST", { list: "chats", ids: ["a", "b", "c", "d"] });
    await call("POST", { list: "chats", ids: ["d", "a", "b", "c"], move: { id: "d", after: null } });
    // The phone had not heard of that one.
    await call("POST", { list: "chats", ids: ["b", "a", "c", "d"], move: { id: "a", after: "b" } });
    expect(await orderOf("chats")).toEqual(["d", "b", "a", "c"]);
  });

  it("puts rows never saved on top, where they were drawn, and keeps one the sender did not know", async () => {
    await call("POST", { list: "chats", ids: ["a", "unknown", "b"] });
    await call("POST", { list: "chats", ids: ["new2", "a", "new1", "b"], move: { id: "new1", after: "a" } });
    expect(await orderOf("chats")).toEqual(["new2", "a", "new1", "unknown", "b"]);
  });
});

describe("pinned chats", () => {
  const pins = async () => (await call("GET")).body.pins;

  it("are one list, each pin told to every window, a chat and a code session alike", async () => {
    await call("POST", { pin: "chat-1", pinned: true });
    expect((await call("POST", { pin: "code-1", pinned: true })).body).toEqual({ order: {}, pins: ["chat-1", "code-1"], projectPins: true });
    expect(broadcastAll).toHaveBeenLastCalledWith({ type: "settings_changed", settings: { pinnedChats: ["chat-1", "code-1"] } });
    await call("POST", { pin: "chat-1", pinned: true });
    await call("POST", { pin: "code-1", pinned: false });
    expect(await pins()).toEqual(["chat-1"]);
  });

  it("hold projects beside chats, in one list and one order", async () => {
    await call("POST", { pin: "chat-1", pinned: true });
    await call("POST", { pin: "project:proj-a", pinned: true });
    await call("POST", { pin: "chat-2", pinned: true });
    await call("POST", { list: "pinned-chats", ids: ["project:proj-a", "chat-2", "chat-1"], move: { id: "project:proj-a", after: null } });
    expect((await call("GET")).body).toEqual({ order: { "pinned-chats": ["project:proj-a", "chat-2", "chat-1"] }, pins: ["chat-1", "project:proj-a", "chat-2"], projectPins: true });
    await call("POST", { pin: "project:proj-a", pinned: false });
    expect(await pins()).toEqual(["chat-1", "chat-2"]);
  });

  it("take in two windows' own old pins, never one unpinned since", async () => {
    await call("POST", { adoptPins: ["a", "b"] });
    await call("POST", { pin: "b", pinned: false });
    await call("POST", { pin: "c", pinned: true });
    await call("POST", { adoptPins: ["b", "d"] });
    expect(await pins()).toEqual(["a", "c", "d"]);
    // Pinned again by hand, it is a pin like any other.
    await call("POST", { pin: "b", pinned: true });
    expect(await pins()).toEqual(["a", "c", "d", "b"]);
  });

  it("lose a chat that is deleted, and so does every list", async () => {
    await call("POST", { pin: "a", pinned: true });
    await call("POST", { list: "chats", ids: ["b", "a"] });
    await call("POST", { list: "in:p", ids: ["a"] });
    const removed = { id: "a", messages: [] } as unknown as Session;
    await removeChatFromLists({
      flushSession: async () => {}, sessionStore: { load: () => removed }, getOrCreateSession: () => removed, saveSession: async () => {},
    } as unknown as ChatRemovalDeps, "a");
    expect((await call("GET")).body).toEqual({ order: { chats: ["b"] }, pins: [], projectPins: true });
    // An old window that still has it pinned does not bring it back.
    await call("POST", { adoptPins: ["a"] });
    expect(await pins()).toEqual([]);
  });
});

describe("a damaged file", () => {
  const file = () => join(dataDir, "sidebar-order.json");

  it("cut short costs no pin, and the next pin joins them", async () => {
    await call("POST", { pin: "a", pinned: true });
    await call("POST", { list: "chats", ids: ["b", "a"] });
    writeFileSync(file(), '{"lists":{"cha');
    expect((await call("GET")).body).toEqual({ order: { chats: ["b", "a"] }, pins: ["a"], projectPins: true });
    expect((await call("POST", { pin: "c", pinned: true })).body.pins).toEqual(["a", "c"]);
  });

  it("gives what of it can be used", async () => {
    writeFileSync(file(), JSON.stringify({ lists: { chats: null, projects: ["p"], apps: [1], elsewhere: ["x"] }, pins: ["a", 7] }));
    expect((await call("GET")).body).toEqual({ order: { projects: ["p"] }, pins: ["a"], projectPins: true });
  });
});

describe("erasing a chat", () => {
  /** The transcripts on this computer, and the chats erased from it. */
  function desktop(...ids: string[]) {
    const kept = new Set(ids);
    const deps = {
      dataDir, flushSession: async () => {}, dropSession: () => {}, memoryIndex: { forgetChunksAtPath: () => {} },
      sessionStore: { erase: (id: string) => (kept.delete(id) ? [`${id}.jsonl`] : []) },
    } as unknown as ChatRemovalDeps;
    return { kept, deps };
  }

  it("erases what was said though its pin cannot be taken off, here and for chats erased elsewhere", async () => {
    await call("POST", { pin: "a", pinned: true });
    rmSync(join(dataDir, "sidebar-order.json"));
    mkdirSync(join(dataDir, "sidebar-order.json")); // nothing can be saved there; the last good copy has the pin
    const { kept, deps } = desktop("a", "b", "c");
    expect(await eraseChat(deps, "a")).toBe(true);
    await eraseChatsErasedElsewhere(deps, ["a", "b", "c"]);
    expect([...kept]).toEqual([]);
    expect(existsSync(join(dataDir, "sync-repo"))).toBe(true);
  });

  it("erases it though the file's lists are not lists, and takes its pin off", async () => {
    writeFileSync(join(dataDir, "sidebar-order.json"), JSON.stringify({ lists: { chats: null }, pins: ["a", "b"] }));
    const { kept, deps } = desktop("a");
    expect(await eraseChat(deps, "a")).toBe(true);
    expect([[...kept], (await call("GET")).body.pins]).toEqual([[], ["b"]]);
  });
});
