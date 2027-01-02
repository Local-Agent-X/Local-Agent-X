// A chat's pin (session/sidebar-order.ts) and its own permission setting
// (autonomy/chat-profile.ts) are kept in two files beside its transcript: what
// becomes of both when the chat is deleted or erased, and which part of a window
// follows when one of them, or the chat's model, changes elsewhere.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetChatProfilesForTest, chatChoiceOf, choicesUnreadable, setChatChoice } from "../src/autonomy/chat-profile.js";
import { eraseChat, removeChatFromLists, type ChatRemovalDeps } from "../src/session/remove.js";
import { pinnedChats, setChatPinned } from "../src/session/sidebar-order.js";
import type { Session } from "../src/types.js";

describe("a chat with a pin and a permission setting of its own", () => {
  let dir = "";
  let transcripts: Set<string>;
  let deps: ChatRemovalDeps;
  const saved = process.env.LAX_DATA_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-pin-permission-"));
    process.env.LAX_DATA_DIR = dir;
    _resetChatProfilesForTest();
    transcripts = new Set(["chat-a", "chat-b"]);
    const session = (id: string) => ({ id, title: id, messages: [], createdAt: 1, updatedAt: 1 }) as Session;
    deps = {
      dataDir: dir, flushSession: async () => {}, dropSession: () => {}, saveSession: async () => {},
      getOrCreateSession: session,
      memoryIndex: { forgetChunksAtPath: () => {} },
      sessionStore: { load: session, erase: (id: string) => (transcripts.delete(id) ? [`${id}.jsonl`] : []) },
    } as unknown as ChatRemovalDeps;
    for (const id of transcripts) {
      setChatPinned(id, true);
      setChatChoice(id, "Safe");
    }
  });
  afterEach(() => {
    _resetChatProfilesForTest();
    if (saved === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("loses both when it is erased, and another chat keeps its own", async () => {
    expect(await eraseChat(deps, "chat-a")).toBe(true);
    expect([...transcripts]).toEqual(["chat-b"]);
    expect(pinnedChats()).toEqual(["chat-b"]);
    expect([chatChoiceOf("chat-a"), chatChoiceOf("chat-b")]).toEqual([undefined, "Safe"]);
  });

  it("only leaves the pins when it is deleted: restored, it is held to the same setting", async () => {
    expect(await removeChatFromLists(deps, "chat-a")).toBe(true);
    expect(pinnedChats()).toEqual(["chat-b"]);
    expect(chatChoiceOf("chat-a")).toBe("Safe");
  });

  it("is erased, and its permission setting with it, though its pin cannot be taken off", async () => {
    for (const name of ["sidebar-order.json", "sidebar-order.json.last-good"]) {
      rmSync(join(dir, name));
      mkdirSync(join(dir, name));
    }
    expect(await eraseChat(deps, "chat-a")).toBe(true);
    expect([...transcripts]).toEqual(["chat-b"]);
    expect([chatChoiceOf("chat-a"), chatChoiceOf("chat-b")]).toEqual([undefined, "Safe"]);
  });

  it("is erased, and its pin with it, though the permission settings cannot be read", async () => {
    writeFileSync(join(dir, "session-permission-choices.json"), "{");
    _resetChatProfilesForTest();
    expect(choicesUnreadable()).toBe(true);
    expect(await eraseChat(deps, "chat-a")).toBe(true);
    expect([...transcripts]).toEqual(["chat-b"]);
    expect(pinnedChats()).toEqual(["chat-b"]);
  });
});

describe("a window told of a change made elsewhere", () => {
  const source = readFileSync(join(process.cwd(), "public/js/chat-ws-handler-misc.js"), "utf8");

  function followed(settings: Record<string, unknown>): string[] {
    const calls: string[] = [];
    const says = (name: string) => (...args: unknown[]) => { if (args.some((arg) => arg !== undefined) || args.length === 0) calls.push(name); };
    const window = { laxOverview: { onModelChanged: says("plan usage"), refresh: says("background") } };
    // eslint-disable-next-line no-new-func
    const handle = new Function("window", "document", "localStorage", "laxOnPermissionChanged", "applySidebarSettings", "laxOnSessionModelChanged",
      `let _providersCacheTime = 0;\n${source}; return handleSettingsChanged;`,
    )(window, { getElementById: () => null }, { getItem: () => null, setItem: () => {} }, says("permission"), says("sidebar"), says("model")) as (msg: unknown) => void;
    handle({ type: "settings_changed", settings });
    return calls.sort();
  }

  it.each([
    [{ chatProfile: { sessionId: "chat-a" } }, ["permission"]],
    [{ pinnedChats: ["chat-a"] }, ["sidebar"]],
    [{ sidebarOrder: { chats: ["chat-a"] } }, ["sidebar"]],
    [{ sessionModel: { sessionId: "chat-a" } }, ["model", "plan usage"]],
    [{ provider: "xai" }, ["plan usage"]],
    [{ aiConnections: true }, []], // losing an AI leaves each chat its permission and its pin
  ])("%j redraws %j and nothing else", (settings, parts) => {
    expect(followed(settings)).toEqual(parts);
  });
});
