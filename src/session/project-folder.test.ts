import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";

const projects = new Map<string, { workspace?: string }>();
vi.mock("../agent-store/project-store.js", () => ({
  ProjectStore: { getInstance: () => ({ get: (id: string) => projects.get(id) ?? null }) },
}));
const workspace = mkdtempSync(join(tmpdir(), "lax-workspace-"));
vi.mock("../config.js", () => ({
  workspacePath: (...segments: string[]) => join(workspace, ...segments),
}));

const { bindSessionFolder, chatSessionFolder, codeSessionFolder, sessionFolderFor, stampSessionProjectFolder, takeBoundFolder, workspaceRelative } = await import("./project-folder.js");
const { sessionWorkRootOf, clearSessionWorkRoot, resolveAgentPathFrom } = await import("../workspace/paths.js");
const { leaveOwnCopy, ownCopyOf, startOwnCopy, _setOwnCopyFileForTest } = await import("../agency/chat-own-copy.js");
const { cleanupWorktree } = await import("../agency/worktree-lifecycle.js");

describe("codeSessionFolder", () => {
  it("is the project's folder when it is a real directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-code-folder-"));
    expect(codeSessionFolder(dir)).toBe(dir);
  });

  it("is nothing for no folder, a missing one, or a file", () => {
    const file = join(mkdtempSync(join(tmpdir(), "lax-code-folder-")), "f.txt");
    writeFileSync(file, "x");
    for (const named of [undefined, "", "  ", join(tmpdir(), "lax-no-such-folder-xyz"), file]) {
      expect(codeSessionFolder(named), String(named)).toBeUndefined();
    }
  });
});

describe("stampSessionProjectFolder", () => {
  it("anchors a code session at its project's folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-code-folder-"));
    projects.set("p1", { workspace: dir });
    expect(stampSessionProjectFolder({ id: "chat-c1", mode: "code", projectId: "p1" })).toBe(dir);
    expect(sessionWorkRootOf("chat-c1")).toBeTruthy();
    clearSessionWorkRoot("chat-c1");
  });

  it("anchors a chat at the workspace folder it was bound to, while it exists", () => {
    mkdirSync(join(workspace, "apps", "calendar"), { recursive: true });
    expect(stampSessionProjectFolder({ id: "chat-b1", folder: "apps/calendar" })).toBe(join(workspace, "apps", "calendar"));
    expect(sessionWorkRootOf("chat-b1")).toBe(join(workspace, "apps", "calendar"));
    clearSessionWorkRoot("chat-b1");
    expect(stampSessionProjectFolder({ id: "chat-b2", folder: "apps/gone" })).toBeUndefined();
    expect(sessionWorkRootOf("chat-b2")).toBeUndefined();
  });

  it("anchors a code session with no project at the app folder it was bound to, and its project wins when it has one", () => {
    // habit-tracker, 2026-12-15: a code chat with no project wrote its plan
    // into apps/habit-tracker and the next turn had no folder at all.
    mkdirSync(join(workspace, "apps", "habits"), { recursive: true });
    expect(stampSessionProjectFolder({ id: "chat-cb", mode: "code", folder: "apps/habits" })).toBe(join(workspace, "apps", "habits"));
    expect(sessionFolderFor({ id: "chat-cb", mode: "code", folder: "apps/habits" })).toBe(join(workspace, "apps", "habits"));
    clearSessionWorkRoot("chat-cb");
    const dir = mkdtempSync(join(tmpdir(), "lax-code-folder-"));
    projects.set("p-both", { workspace: dir });
    expect(stampSessionProjectFolder({ id: "chat-cp", mode: "code", projectId: "p-both", folder: "apps/habits" })).toBe(dir);
    clearSessionWorkRoot("chat-cp");
  });

  it("leaves an unbound chat, an App IDE session and a code session without a project folder alone", () => {
    projects.set("p2", { workspace: mkdtempSync(join(tmpdir(), "lax-code-folder-")) });
    projects.set("p3", {});
    expect(stampSessionProjectFolder({ id: "chat-x", projectId: "p2" })).toBeUndefined();
    expect(stampSessionProjectFolder({ id: "ide-todo", mode: "code", projectId: "p2" })).toBeUndefined();
    expect(stampSessionProjectFolder({ id: "chat-y", mode: "code", projectId: "p3" })).toBeUndefined();
    expect(stampSessionProjectFolder({ id: "chat-z", mode: "code" })).toBeUndefined();
    for (const id of ["chat-x", "ide-todo", "chat-y", "chat-z"]) expect(sessionWorkRootOf(id)).toBeUndefined();
  });
});

// A chat that starts building without a folder gets one: the app's folder in
// the workspace, bound by the tool that created it and kept by the turn's end.
// Where a chat's terminal opens (GET /api/session-folder): read from the
// session's record, with no turn running and nothing stamped.
describe("sessionFolderFor", () => {
  it("is a code session's project folder, a chat's bound folder, an App IDE session's app folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-code-folder-"));
    projects.set("p-term", { workspace: dir });
    mkdirSync(join(workspace, "apps", "label-check"), { recursive: true });
    expect(sessionFolderFor({ id: "chat-t1", mode: "code", projectId: "p-term" })).toBe(dir);
    expect(sessionFolderFor({ id: "chat-t2", folder: "apps/label-check" })).toBe(join(workspace, "apps", "label-check"));
    expect(sessionFolderFor({ id: "ide-label-check" })).toBe(join(workspace, "apps", "label-check"));
    expect(sessionWorkRootOf("chat-t1")).toBeUndefined(); // reading it stamps nothing
  });

  it("is nothing for a chat with no folder, an app that is gone, or an id that is no app", () => {
    expect(sessionFolderFor({ id: "chat-t3" })).toBeUndefined();
    expect(sessionFolderFor({ id: "ide-no-such-app" })).toBeUndefined();
    expect(sessionFolderFor({ id: "ide-../../etc" })).toBeUndefined();
  });
});

// Two chats on one project: the one given its own copy (a real git worktree,
// cut from a throwaway repo) works there, never in the folder they share.
describe("a chat with its own copy of its project", { timeout: REAL_PROCESS_TEST_TIMEOUT_MS }, () => {
  let root: string;
  let shared: string;
  let copies: { sessionId: string; name: string }[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lax-own-copy-folder-"));
    shared = join(root, "repo");
    copies = [];
    const git = (...args: string[]) => execFileSync("git", args, { cwd: shared });
    mkdirSync(shared);
    git("init", "-q", "-b", "main");
    writeFileSync(join(shared, "app.ts"), "one\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
    projects.set("p-shared", { workspace: shared });
    _setOwnCopyFileForTest(join(root, "session-worktrees.json"));
  });
  afterEach(async () => {
    for (const { sessionId, name } of copies) {
      await leaveOwnCopy(sessionId);
      await cleanupWorktree(name); // a copy whose record is already dropped still holds its worktree slot
      clearSessionWorkRoot(sessionId);
    }
    _setOwnCopyFileForTest(null);
    projects.delete("p-shared");
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const onShared = (id: string) => ({ id, mode: "code" as const, projectId: "p-shared" });
  async function giveOwnCopy(sessionId: string): Promise<string> {
    const started = await startOwnCopy(sessionId, shared);
    if (!started.ok) throw new Error(started.error);
    copies.push(started.copy);
    expect(started.copy.path).not.toBe(shared);
    expect(existsSync(join(started.copy.path, "app.ts"))).toBe(true);
    return started.copy.path;
  }

  it("is anchored in the copy, and in the shared folder before it has one", async () => {
    const session = onShared("chat-own-1");
    expect(stampSessionProjectFolder(session)).toBe(shared);
    expect(sessionWorkRootOf(session.id)).toBe(shared);

    const copy = await giveOwnCopy(session.id);
    expect(stampSessionProjectFolder(session)).toBe(copy);
    expect(sessionWorkRootOf(session.id)).toBe(copy);
    expect(resolveAgentPathFrom(workspace, "app.ts", session.id)).toBe(join(copy, "app.ts"));

    // Another chat on the same project keeps the shared folder.
    expect(stampSessionProjectFolder(onShared("chat-own-other"))).toBe(shared);
    expect(sessionWorkRootOf("chat-own-other")).toBe(shared);
    clearSessionWorkRoot("chat-own-other");
  });

  it("opens its terminal in the copy, and in the shared folder before it has one", async () => {
    const session = onShared("chat-own-2");
    expect(sessionFolderFor(session)).toBe(shared);
    const copy = await giveOwnCopy(session.id);
    expect(sessionFolderFor(session)).toBe(copy);
    expect(sessionWorkRootOf(session.id)).toBeUndefined();
  });

  it("goes back to the shared folder once it leaves the copy", async () => {
    const session = onShared("chat-own-3");
    const copy = await giveOwnCopy(session.id);
    stampSessionProjectFolder(session);
    expect(sessionWorkRootOf(session.id)).toBe(copy);

    expect((await leaveOwnCopy(session.id)).left).toBe(true);
    expect(stampSessionProjectFolder(session)).toBe(shared);
    expect(sessionWorkRootOf(session.id)).toBe(shared);
    expect(sessionFolderFor(session)).toBe(shared);
  });

  it("goes back to the shared folder, and forgets the copy, when the copy is gone from disk", async () => {
    const session = onShared("chat-own-4");
    const copy = await giveOwnCopy(session.id);
    stampSessionProjectFolder(session);
    expect(sessionWorkRootOf(session.id)).toBe(copy);

    await rm(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    expect(stampSessionProjectFolder(session)).toBe(shared);
    expect(sessionWorkRootOf(session.id)).toBe(shared);
    expect(ownCopyOf(session.id)).toBeNull();
  });

  it("never anchors an App IDE session, even with a copy on record", async () => {
    const session = onShared("ide-own-5");
    await giveOwnCopy(session.id);
    expect(stampSessionProjectFolder(session)).toBeUndefined();
    expect(sessionWorkRootOf(session.id)).toBeUndefined();
    expect(ownCopyOf(session.id)).not.toBeNull();
  });
});

describe("bindSessionFolder", () => {
  it("binds an unbound chat to an app folder inside the workspace, once, and hands the turn the folder to keep", () => {
    const dir = join(workspace, "apps", "todo");
    mkdirSync(dir, { recursive: true });
    expect(bindSessionFolder("chat-n1", dir)).toBe("apps/todo");
    expect(sessionWorkRootOf("chat-n1")).toBe(dir);
    expect(bindSessionFolder("chat-n1", join(workspace, "apps", "other"))).toBeNull();
    expect(takeBoundFolder("chat-n1")).toBe("apps/todo");
    expect(takeBoundFolder("chat-n1")).toBeUndefined();
    clearSessionWorkRoot("chat-n1");
  });

  it("never binds a session that already has a folder, nor to a folder outside the workspace", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-code-folder-"));
    projects.set("p4", { workspace: dir });
    stampSessionProjectFolder({ id: "chat-c4", mode: "code", projectId: "p4" });
    expect(bindSessionFolder("chat-c4", join(workspace, "apps", "todo"))).toBeNull();
    expect(sessionWorkRootOf("chat-c4")).toBe(dir);
    clearSessionWorkRoot("chat-c4");
    expect(bindSessionFolder("chat-n2", dir)).toBeNull();
    expect(sessionWorkRootOf("chat-n2")).toBeUndefined();
    expect(bindSessionFolder(undefined, join(workspace, "apps", "todo"))).toBeNull();
  });

  it("chatSessionFolder and workspaceRelative agree on what is inside the workspace", () => {
    expect(workspaceRelative(join(workspace, "apps", "todo"))).toBe("apps/todo");
    expect(workspaceRelative(workspace)).toBeNull();
    expect(workspaceRelative(tmpdir())).toBeNull();
    expect(chatSessionFolder("apps/todo")).toBe(join(workspace, "apps", "todo"));
    expect(chatSessionFolder(tmpdir())).toBeUndefined();
  });
});
