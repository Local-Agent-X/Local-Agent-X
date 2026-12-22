// Where a chat's terminal opens: the folder on the chat's record, asked for by
// the Terminal tab when it starts that chat's shell.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../server-context.js";

const workspace = mkdtempSync(join(tmpdir(), "lax-workspace-"));
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  workspacePath: (...segments: string[]) => join(workspace, ...segments),
}));

const projects = new Map<string, { workspace?: string }>();
vi.mock("../agent-store/project-store.js", () => ({
  ProjectStore: { getInstance: () => ({ get: (id: string) => projects.get(id) ?? null }) },
}));

const { handleSessionFolderRoute } = await import("./session-folder.js");

const broadcastAll = vi.fn();

async function ask(query: string, sessions: Record<string, Record<string, unknown>>, opts: { method?: string; role?: string } = {}): Promise<{ status: number; body: Record<string, unknown> } | null> {
  let status = 0;
  let body = "";
  const res = { writeHead(code: number) { status = code; return res; }, setHeader() {}, end(b: string) { body = b; } } as unknown as ServerResponse;
  const ctx = { broadcastAll, sessionStore: { load: (id: string) => (sessions[id] ? { id, ...sessions[id] } : null) } } as unknown as ServerContext;
  const handled = await handleSessionFolderRoute(opts.method ?? "GET", new URL(`http://127.0.0.1${query}`), { headers: {} } as IncomingMessage, res, ctx, (opts.role ?? "operator") as never);
  return handled ? { status, body: JSON.parse(body) as Record<string, unknown> } : null;
}

describe("GET /api/session-folder", () => {
  it("is the folder the chat was bound to, while it exists", async () => {
    mkdirSync(join(workspace, "apps", "label-check"), { recursive: true });
    const sessions = { "chat-a": { folder: "apps/label-check" }, "chat-b": { folder: "apps/gone" }, "chat-c": {} };
    expect((await ask("/api/session-folder?session=chat-a", sessions))?.body).toEqual({ folder: join(workspace, "apps", "label-check") });
    expect((await ask("/api/session-folder?session=chat-b", sessions))?.body).toEqual({ folder: null });
    expect((await ask("/api/session-folder?session=chat-c", sessions))?.body).toEqual({ folder: null });
  });

  it("is null for a chat with no record, and refuses an id that is not one", async () => {
    expect((await ask("/api/session-folder?session=chat-unknown", {}))?.body).toEqual({ folder: null });
    expect((await ask("/api/session-folder?session=..%2F..%2Fetc", {}))?.status).toBe(400);
    expect((await ask("/api/session-folder", {}))?.status).toBe(400);
  });

  // A build wrote its spec and plan and the owner could not read them (2026-11-25).
  it("lists the project's markdown at its root, spec/ and twins/, and reads one of them", async () => {
    const dir = join(workspace, "apps", "docs-app");
    mkdirSync(join(dir, "spec"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "# Docs app");
    writeFileSync(join(dir, "spec", "plan.md"), "## Chunk 1");
    writeFileSync(join(dir, "src", "notes.md"), "not a project document");
    const sessions = { "chat-d": { folder: "apps/docs-app" } };
    const listed = await ask("/api/session-folder/docs?session=chat-d", sessions);
    expect((listed?.body.docs as Array<{ path: string }>).map((d) => d.path).sort()).toEqual(["README.md", "spec/plan.md"]);
    expect((await ask("/api/session-folder/doc?session=chat-d&path=spec%2Fplan.md", sessions))?.body).toEqual({ path: "spec/plan.md", text: "## Chunk 1" });
  });

  it("reads only markdown inside the chat's own project", async () => {
    const sessions = { "chat-d": { folder: "apps/docs-app" } };
    expect((await ask("/api/session-folder/doc?session=chat-d&path=..%2F..%2Fsecret.md", sessions))?.status).toBe(404);
    expect((await ask("/api/session-folder/doc?session=chat-d&path=package.json", sessions))?.status).toBe(404);
    expect((await ask("/api/session-folder/docs?session=chat-none", {}))?.body).toEqual({ folder: null, docs: [] });
  });

  it("leaves every other path to the next handler", async () => {
    expect(await ask("/api/sessions/chat-a", {})).toBeNull();
  });
});

// 2026-12-22: the composer said "No project" in a code session, and nothing on
// screen said which folder or branch it worked in.
describe("GET /api/session-folder/git", () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });

  it("is a code session's folder and the branch it is on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-code-repo-"));
    git(dir, "init", "-b", "feature/chips");
    projects.set("p-repo", { workspace: dir });
    const sessions = { "chat-r": { mode: "code", projectId: "p-repo" } };
    expect((await ask("/api/session-folder/git?session=chat-r", sessions))?.body).toEqual({ folder: dir, branch: "feature/chips", detached: false });
    git(dir, "commit", "--allow-empty", "-m", "first");
    git(dir, "checkout", "--detach");
    const detached = (await ask("/api/session-folder/git?session=chat-r", sessions))?.body;
    expect(detached).toMatchObject({ folder: dir, detached: true });
    expect(String(detached?.branch)).toMatch(/^[0-9a-f]{7}$/);
  });

  it("has no branch for a folder that is not a repository, and no folder for a chat with none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-code-plain-"));
    projects.set("p-plain", { workspace: dir });
    expect((await ask("/api/session-folder/git?session=chat-p", { "chat-p": { mode: "code", projectId: "p-plain" } }))?.body).toEqual({ folder: dir, branch: null, detached: false });
    expect((await ask("/api/session-folder/git?session=chat-none", {}))?.body).toEqual({ folder: null, branch: null, detached: false });
  });

  it("answers for a code session not saved yet from the project it names, and its record wins once it has one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-code-new-"));
    const other = mkdtempSync(join(tmpdir(), "lax-code-other-"));
    projects.set("p-new", { workspace: dir });
    projects.set("p-other", { workspace: other });
    expect((await ask("/api/session-folder/git?session=chat-new&project=p-new", {}))?.body).toMatchObject({ folder: dir });
    expect((await ask("/api/session-folder?session=chat-new&project=p-new", {}))?.body).toEqual({ folder: dir });
    expect((await ask("/api/session-folder?session=chat-new&project=p-missing", {}))?.body).toEqual({ folder: null });
    const saved = { "chat-new": { mode: "code", projectId: "p-other" } };
    expect((await ask("/api/session-folder?session=chat-new&project=p-new", saved))?.body).toEqual({ folder: other });
  });

  it("changes nothing: a POST is not this route's", async () => {
    expect(await ask("/api/session-folder/git?session=chat-r", {}, { method: "POST" })).toBeNull();
  });
});

// 2026-11-30: a chat's Gradle build (process_start) ran while the Overview's
// Background said there was nothing.
describe("GET /api/session-folder/processes", () => {
  it("is the programs this chat started that still run, and no one else's", async () => {
    const { SESSIONS } = await import("../tools/process-session.js");
    const proc = (id: string, startedBy: string, exitedAt: number | null) =>
      SESSIONS.set(id, { sessionId: id, command: `gradlew ${id}`, startedBy, startedAt: 1, exitedAt } as never);
    proc("px-mine", "chat-p", null);
    proc("px-done", "chat-p", 5);
    proc("px-other", "chat-q", null);
    try {
      const got = await ask("/api/session-folder/processes?session=chat-p", {});
      expect(got?.body).toEqual({ processes: [{ id: "px-mine", command: "gradlew px-mine", startedAt: 1 }] });
    } finally {
      for (const id of ["px-mine", "px-done", "px-other"]) SESSIONS.delete(id);
    }
  });
});

// 2026-12-11: a Background row showed the first 70 characters of a command,
// and opening it did nothing.
describe("/api/session-folder/processes/<id>", () => {
  async function withProcesses(run: () => Promise<void>) {
    const { SESSIONS } = await import("../tools/process-session.js");
    const base = { pid: null, child: null, exitCode: null, truncated: false, stderr: "warn: slow", exitedAt: null };
    SESSIONS.set("pd-mine", { ...base, sessionId: "pd-mine", command: "npm rebuild better-sqlite3 && npx vitest run --maxWorkers=2", cwdHint: "C:/w", startedBy: "chat-p", startedAt: 7, stdout: Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n") } as never);
    SESSIONS.set("pd-other", { ...base, sessionId: "pd-other", command: "secret build", startedBy: "chat-q", startedAt: 1, stdout: "" } as never);
    try { await run(); } finally { SESSIONS.delete("pd-mine"); SESSIONS.delete("pd-other"); }
  }

  it("is the whole command, where it runs and the end of what it printed", () => withProcesses(async () => {
    const got = (await ask("/api/session-folder/processes/pd-mine?session=chat-p", {}))?.body;
    expect(got).toMatchObject({ id: "pd-mine", command: "npm rebuild better-sqlite3 && npx vitest run --maxWorkers=2", cwd: "C:/w", startedAt: 7, errors: "warn: slow" });
    const lines = String(got?.output).split("\n");
    expect(lines).toHaveLength(80);
    expect(lines.at(-1)).toBe("line 99");
  }));

  it("is not another chat's program", () => withProcesses(async () => {
    expect((await ask("/api/session-folder/processes/pd-other?session=chat-p", {}))?.status).toBe(404);
    expect((await ask("/api/session-folder/processes/pd-other/stop?session=chat-p", {}, { method: "POST" }))?.status).toBe(404);
  }));

  it("is stopped by the owner, which every open tab hears; never by the agent", () => withProcesses(async () => {
    broadcastAll.mockClear();
    expect((await ask("/api/session-folder/processes/pd-mine/stop?session=chat-p", {}, { method: "POST", role: "agent" }))?.status).toBe(403);
    expect(broadcastAll).not.toHaveBeenCalled();
    expect((await ask("/api/session-folder/processes/pd-mine/stop?session=chat-p", {}, { method: "POST" }))?.body).toEqual({ stopped: "pd-mine" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { processes: true } });
  }));

  it("refuses a GET stop and a POST read", () => withProcesses(async () => {
    expect(await ask("/api/session-folder/processes/pd-mine/stop?session=chat-p", {})).toBeNull();
    expect(await ask("/api/session-folder/processes/pd-mine?session=chat-p", {}, { method: "POST" })).toBeNull();
  }));
});

// 2026-12-11: the meter said "20% used" and nothing said what filled it.
describe("GET /api/session-folder/context", () => {
  it("is what the conversation the model is sent is spent on, after the checkpoint", async () => {
    const messages = [
      { role: "user", content: "old question ".repeat(200) },
      { role: "assistant", content: "old answer ".repeat(200) },
      { role: "user", content: "read the file" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }] },
      { role: "tool", tool_call_id: "c1", content: "x".repeat(4000) },
      { role: "assistant", content: "It exports one function." },
    ];
    const sessions = { "chat-c": { messages, compactionCheckpoint: { summary: "They asked an old question.", coversThrough: 2 } } };
    const got = (await ask("/api/session-folder/context?session=chat-c&window=1000000", sessions))?.body as { messages: number; parts: Array<{ key: string; tokens: number; count: number }>; tools: Array<{ name: string; calls: number }> };
    const part = (k: string) => got.parts.find((p) => p.key === k);
    expect(got.messages).toBe(5);
    expect(part("summary")?.count).toBe(1);
    expect(part("user")?.count).toBe(1);
    expect(part("replies")?.count).toBe(1);
    expect(part("toolCalls")?.count).toBe(1);
    expect(part("toolResults")?.tokens).toBeGreaterThan(900);
    expect(got.tools).toEqual([{ name: "read_file", tokens: part("toolResults")?.tokens, calls: 1 }]);
  });

  it("is empty for a chat with no record", async () => {
    const got = (await ask("/api/session-folder/context?session=chat-none", {}))?.body as { messages: number; tools: unknown[] };
    expect(got.messages).toBe(0);
    expect(got.tools).toEqual([]);
  });
});

// 2026-12-11: a card named the file it read or edited and nothing opened it.
describe("GET /api/session-folder/file", () => {
  it("is a text file in the chat's folder, by a relative or a full path", async () => {
    const dir = join(workspace, "apps", "file-app");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "main.ts"), "line 1\nline 2");
    const sessions = { "chat-f": { folder: "apps/file-app" } };
    expect((await ask("/api/session-folder/file?session=chat-f&path=main.ts", sessions))?.body).toMatchObject({ text: "line 1\nline 2", truncated: false });
    expect((await ask(`/api/session-folder/file?session=chat-f&path=${encodeURIComponent(join(dir, "main.ts"))}`, sessions))?.body).toMatchObject({ text: "line 1\nline 2" });
  });

  it("refuses a file outside the chat's folder and the workspace, a sensitive one, and the agent", async () => {
    const dir = join(workspace, "apps", "file-app");
    writeFileSync(join(dir, ".env"), "KEY=secret");
    const sessions = { "chat-f": { folder: "apps/file-app" } };
    expect((await ask(`/api/session-folder/file?session=chat-f&path=${encodeURIComponent(join(tmpdir(), "elsewhere.txt"))}`, sessions))?.status).toBe(404);
    expect((await ask("/api/session-folder/file?session=chat-f&path=.env", sessions))?.status).toBe(404);
    expect((await ask("/api/session-folder/file?session=chat-f&path=main.ts", sessions, { role: "agent" }))?.status).toBe(403);
  });
});
