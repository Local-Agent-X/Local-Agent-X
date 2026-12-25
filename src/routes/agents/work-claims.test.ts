import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A chat's project folder is its own `folder` here; the real resolver only
// accepts folders inside the workspace, which a temp repo is not.
vi.mock("../../session/project-folder.js", () => ({ sessionProjectFolder: (s: { folder?: string }) => s.folder }));
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../../ops/types.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleWorkClaimRoutes, handoffPartnersOf, othersInProjectOf, workClaimRows } from "./work-claims.js";
import { holderNamesFrom, recordClaims, taskTitle, _resetWorkClaimsForTest, _setWorkClaimsForTest } from "../../agency/work-claims.js";
import { ownCopyView } from "./own-copy.js";
import { clearSessionOwner, registerChildSessionOwner } from "../../browser/session-owner-registry.js";
import type { SessionMetadata } from "../../memory/session-metadata-cache.js";
import type { Session } from "../../types.js";

let repo: string;
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "lax-rows-"));
  repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  _setWorkClaimsForTest({ dir: join(root, "holders"), readOp: (id) => ({ id, lane: id === "op-w" ? "agent" : "interactive", status: "running", task: `task of ${id}`, canonical: { leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } }) as unknown as Op });
});
afterEach(() => _resetWorkClaimsForTest());

describe("GET /api/work-claims rows", () => {
  // The Agents tab listed every pair of agents in the same files under SAME
  // FILES, a warning on each row, for work the owner had not handed out and
  // could do nothing about; the agents are told where it happens (2026-12-24).
  it("lists every live holder with its areas, and never which agents overlap each other", () => {
    recordClaims({ sessionId: "chat-a", opId: "op-a", paths: [join(repo, "src", "voice")], source: "declared", displayName: "Voice chat" });
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(repo, "src", "voice", "stt.ts")], source: "written", displayName: "Fix STT" });
    recordClaims({ sessionId: "chat-c", opId: "op-c", paths: [join(repo, "docs", "a.md")], source: "written", displayName: "Docs" });
    const rows = Object.fromEntries(workClaimRows().map((r) => [r.sessionId, r]));
    expect(rows["chat-a"]).toMatchObject({ kind: "chat", state: "active", folder: "repo", areas: ["src/voice"], task: "task of op-a" });
    expect(rows["agent-1"]).toMatchObject({ kind: "worker", opId: "op-w", areas: ["src/voice/stt.ts"] });
    for (const row of Object.values(rows)) expect(Object.keys(row).filter((k) => /clash/i.test(k)), row.sessionId).toEqual([]);
  });

  it("gives a chat the other agents in its project, flagged when they are in its files", () => {
    recordClaims({ sessionId: "chat-a", opId: "op-a", paths: [join(repo, "src", "voice")], source: "declared", displayName: "Voice chat" });
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(repo, "src", "voice", "stt.ts")], source: "written", displayName: "Fix STT" });
    recordClaims({ sessionId: "chat-c", opId: "op-c", paths: [join(repo, "docs", "a.md")], source: "written", displayName: "Docs" });
    const others = othersInProjectOf("chat-a");
    expect(others.map((o) => [o.displayName, o.clashesWithMe]).sort()).toEqual([["Docs", false], ["Fix STT", true]]);
    expect(othersInProjectOf("chat-elsewhere")).toEqual([]);
  });

  it("drops a stale clash when another repository reuses the worktree path", () => {
    const second = join(repo, "..", "pc-lights");
    const worktree = join(repo, "..", "autobuild-c2");
    mkdirSync(worktree);
    const pointWorktreeAt = (project: string) => {
      const gitdir = join(project, ".git", "worktrees", "c2");
      mkdirSync(gitdir, { recursive: true });
      writeFileSync(join(gitdir, "commondir"), "../..");
      writeFileSync(join(worktree, ".git"), `gitdir: ${gitdir}`);
    };
    const file = "ARCHITECTURE.md";
    recordClaims({ sessionId: "chat-a", opId: "op-a", paths: [join(repo, file)], source: "written" });
    pointWorktreeAt(repo);
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(worktree, file)], source: "written" });
    expect(othersInProjectOf("chat-a")).toMatchObject([{ sessionId: "agent-1", clashesWithMe: true }]);

    pointWorktreeAt(second);
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(worktree, file)], source: "written" });
    expect(othersInProjectOf("chat-a")).toEqual([]);
    expect(workClaimRows().filter((h) => h.sessionId === "agent-1")).toHaveLength(1);
  });

  // Six spec files showed as "spec/constitution.md/", files drawn as folders.
  it("shortens many claimed files to their folders, never a file with a slash", () => {
    const files = ["constitution", "product", "architecture", "design", "ledger", "plan"].map((n) => join(repo, "spec", `${n}.md`));
    recordClaims({ sessionId: "chat-many", opId: "op-m", paths: [...files, join(repo, "README.md"), join(repo, "app", "src", "main", "A.kt")], source: "written", displayName: "Many" });
    const row = workClaimRows().find((r) => r.sessionId === "chat-many")!;
    expect(row.areas.sort()).toEqual(["README.md", "app/src/", "spec/"]);
  });

  // "Continue in Code mode" left the source chat listed as "1 other agent
  // here" in the Code session, idle and done with that work (2026-12-03).
  it("leaves out a handoff partner between messages, and lists it once it works again", () => {
    let sourceRunning = false;
    _setWorkClaimsForTest({ dir: join(repo, "..", "holders2"), readOp: (id) => ({ id, lane: "interactive", status: id === "op-src" && !sourceRunning ? "completed" : "running", task: `task of ${id}`, canonical: { leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } }) as unknown as Op });
    recordClaims({ sessionId: "fork-code", opId: "op-code", paths: [join(repo, "spec")], source: "written", displayName: "Code: habit" });
    recordClaims({ sessionId: "chat-src", opId: "op-src", paths: [join(repo, "spec")], source: "written", displayName: "habit chat" });
    const partners = handoffPartnersOf("fork-code", [{ id: "fork-code", forkedFrom: "chat-src" }, { id: "chat-src" }]);
    expect([...partners]).toEqual(["chat-src"]);
    expect(othersInProjectOf("fork-code").map((o) => o.displayName)).toEqual(["habit chat"]);
    expect(othersInProjectOf("fork-code", undefined, partners)).toEqual([]);
    expect([...handoffPartnersOf("chat-src", [{ id: "fork-code", forkedFrom: "chat-src" }])]).toEqual(["fork-code"]);
    sourceRunning = true;
    expect(othersInProjectOf("fork-code", undefined, partners).map((o) => o.displayName)).toEqual(["habit chat"]);
  });
});

// Live 2026-11-20: the strip named chats by the first words of the turn that
// started their work ("yes part of the repo"), never by their titles.
describe("the strip names chats as the chat list does", () => {
  const meta = (id: string, title: string, removedAt?: number): SessionMetadata =>
    ({ id, title, updatedAt: 1_000, messageCount: 2, ...(removedAt ? { removedAt } : {}) });

  it("by title, a worker by its task, and a deleted chat not at all", () => {
    recordClaims({ sessionId: "chat-a", opId: "op-a", paths: [join(repo, "src")], source: "written", displayName: "yes part of the repo" });
    recordClaims({ sessionId: "chat-gone", opId: "op-g", paths: [join(repo, "docs")], source: "written", displayName: "old words" });
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(repo, "lib")], source: "written", displayName: "Fix STT" });
    const names = holderNamesFrom([meta("chat-a", "Delete member request"), meta("chat-gone", "Old chat", 2_000)]);
    const rows = workClaimRows(names);
    expect(rows.map((r) => r.displayName).sort()).toEqual(["Delete member request", "Fix STT"]);
    expect(othersInProjectOf("agent-1", names).map((o) => o.displayName)).toEqual(["Delete member request"]);
  });

  it("a chat writing a checkout of its own shares no folder with the chats in the project folder", () => {
    // A worktree of the same repo, laid out as git does: a `.git` file whose gitdir names the common dir.
    const own = join(repo, "..", "own-checkout");
    const gitdir = join(repo, ".git", "worktrees", "own");
    mkdirSync(gitdir, { recursive: true });
    mkdirSync(own, { recursive: true });
    writeFileSync(join(gitdir, "commondir"), "../..");
    writeFileSync(join(own, ".git"), `gitdir: ${gitdir}`);
    recordClaims({ sessionId: "chat-shared", opId: "op-s", paths: [join(repo, "a.ts")], source: "written", displayName: "Shared" });
    const ctx = { sessionStore: { load: (id: string) => ({ id, title: id, messages: [], createdAt: 0, updatedAt: 0, folder: repo }) as unknown as Session } };
    // Not written anywhere yet: its project folder is the one the others write.
    expect(ownCopyView(ctx as never, "chat-mine").sharesFolderWith).toEqual(["Shared"]);
    recordClaims({ sessionId: "chat-mine", opId: "op-m", paths: [join(own, "a.ts")], source: "written", displayName: "Mine" });
    expect(ownCopyView(ctx as never, "chat-mine").sharesFolderWith).toEqual([]);
  });
});

// Live 2026-11-21 (label-check): a build's worker, editing the project for the
// chat that started it, raised "same folder" on that chat; and a worker that
// had finished was still shown clashing with the one that retried its chunk.
describe("a chat's own build workers", () => {
  const ctx = () => ({ sessionStore: { load: (id: string) => ({ id, title: id, messages: [], createdAt: 0, updatedAt: 0, folder: repo }) as unknown as Session } });

  it("are not chats sharing its folder or clashing with it; another chat's worker still is", () => {
    recordClaims({ sessionId: "chat-a", opId: "op-a", paths: [join(repo, "package.json")], source: "written", displayName: "Build chat" });
    recordClaims({ sessionId: "agent-own", opId: "op-w", paths: [join(repo, "package.json")], source: "written", displayName: "Chunk 1/13: App skeleton" });
    recordClaims({ sessionId: "agent-other", opId: "op-w", paths: [join(repo, "package.json")], source: "written", displayName: "Someone else's worker" });
    registerChildSessionOwner("agent-own", "chat-a");
    try {
      expect(ownCopyView(ctx() as never, "chat-a").sharesFolderWith).toEqual(["Someone else's worker"]);
      const others = Object.fromEntries(othersInProjectOf("chat-a").map((o) => [o.sessionId, o.clashesWithMe]));
      expect(others).toEqual({ "agent-own": false, "agent-other": true });
    } finally {
      clearSessionOwner("agent-own");
    }
  });

  // Shop Helper, 2026-11-27: chunks 2 and 3 were flagged "same files" for
  // different files in src/shared/, which the build merges itself.
  it("workers of one build are the build's to merge: neither is in the other's files", () => {
    const build = (id: string) => id.startsWith("op-chunk");
    _setWorkClaimsForTest({
      dir: join(repo, "..", "holders"),
      readOp: (id) => ({ id, lane: id === "op-chat" ? "interactive" : "agent", status: "running", task: id, contextPack: { routing: { buildWorker: build(id) } }, canonical: { leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } }) as unknown as Op,
    });
    recordClaims({ sessionId: "agent-c2", opId: "op-chunk-2", paths: [join(repo, "src", "shared", "storeSchema.ts")], source: "declared", displayName: "Chunk 2/9" });
    recordClaims({ sessionId: "agent-c3", opId: "op-chunk-3", paths: [join(repo, "src", "shared")], source: "declared", displayName: "Chunk 3/9" });
    expect(othersInProjectOf("agent-c2")).toMatchObject([{ sessionId: "agent-c3", clashesWithMe: false }]);
    const inMyFiles = () => Object.fromEntries(othersInProjectOf("chat-x").map((o) => [o.sessionId, o.clashesWithMe]));
    // A chat outside the build is told of the worker whose folder holds its file,
    recordClaims({ sessionId: "chat-x", opId: "op-chat", paths: [join(repo, "src", "shared", "prompt.ts")], source: "written", displayName: "Your chat" });
    expect(inMyFiles()).toEqual({ "agent-c2": false, "agent-c3": true });
    // and of the one writing the very file it writes.
    recordClaims({ sessionId: "chat-x", opId: "op-chat", paths: [join(repo, "src", "shared", "storeSchema.ts")], source: "written", displayName: "Your chat" });
    expect(inMyFiles()).toEqual({ "agent-c2": true, "agent-c3": true });
  });

  it("a worker that has finished clashes with nothing", () => {
    _setWorkClaimsForTest({
      dir: join(repo, "..", "holders"),
      readOp: (id) => ({ id, lane: "agent", status: id === "op-done" ? "completed" : "running", task: id, canonical: { leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } }) as unknown as Op,
    });
    recordClaims({ sessionId: "agent-first", opId: "op-done", paths: [join(repo, "package.json")], source: "written", displayName: "Chunk 1/13: App skeleton" });
    recordClaims({ sessionId: "agent-retry", opId: "op-live", paths: [join(repo, "package.json")], source: "written", displayName: "Chunk 1/13: App skeleton (retry)" });
    expect(workClaimRows().find((r) => r.sessionId === "agent-first")!.state).toBe("recent");
    expect(othersInProjectOf("agent-retry")).toEqual([]);
    expect(othersInProjectOf("agent-first")).toMatchObject([{ sessionId: "agent-retry", clashesWithMe: false }]);
  });

  // A campaign's orchestrator opened every brief with the same paragraph, and
  // each of its workers' rows read "How this harness works (not part of the
  // problem): your harness work folder is an e…" under the name (2026-12-24).
  it("a worker's brief is not shown as its task: one agent wrote it for another", () => {
    const brief = "How this harness works (not part of the problem): your harness work folder is an empty scratch folder.\n\nFix the reset-password page.";
    _setWorkClaimsForTest({
      dir: join(repo, "..", "holders"),
      readOp: (id) => ({ id, lane: id === "op-chat" ? "interactive" : "agent", status: "running", task: id === "op-chat" ? "fix the tv page" : brief, canonical: { leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } }) as unknown as Op,
    });
    recordClaims({ sessionId: "agent-s1", opId: "op-s1", paths: [join(repo, "apps", "web", "ResetPassword.tsx")], source: "written", displayName: "worker S-a0902f" });
    recordClaims({ sessionId: "chat-tv", opId: "op-chat", paths: [join(repo, "apps", "web", "TvDisplay.tsx")], source: "written", displayName: "TV page" });
    const rows = Object.fromEntries(workClaimRows().map((r) => [r.sessionId, r]));
    expect(rows["agent-s1"]).toMatchObject({ displayName: "worker S-a0902f", task: "", areas: ["apps/web/ResetPassword.tsx"] });
    expect(rows["chat-tv"].task).toBe("fix the tv page");
    expect(othersInProjectOf("chat-tv")).toMatchObject([{ sessionId: "agent-s1", task: "" }]);
  });

  // Live 2026-11-22: five finished build workers sat in the strip for two
  // hours, each named with the first 60 characters of its raw prompt.
  it("the route lists who is working, not a worker that has finished", async () => {
    _setWorkClaimsForTest({
      dir: join(repo, "..", "holders"),
      readOp: (id) => ({ id, lane: "agent", status: id === "op-done" ? "completed" : "running", task: id, canonical: { leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } }) as unknown as Op,
    });
    recordClaims({ sessionId: "agent-first", opId: "op-done", paths: [join(repo, "a.ts")], source: "written", displayName: "Chunk 1/13: App skeleton" });
    recordClaims({ sessionId: "agent-retry", opId: "op-live", paths: [join(repo, "b.ts")], source: "written", displayName: "Chunk 1/13: App skeleton (retry)" });
    let body = "";
    const res = { writeHead() { return res; }, setHeader() {}, end(b: string) { body = b; } } as unknown as ServerResponse;
    const ctx = { sessionStore: { list: () => [], load: () => null }, config: {} };
    await handleWorkClaimRoutes("GET", new URL("http://127.0.0.1/api/work-claims"), { headers: {} } as IncomingMessage, res, ctx as never, "operator" as never);
    expect((JSON.parse(body).holders as Array<{ sessionId: string }>).map((h) => h.sessionId)).toEqual(["agent-retry"]);
  });

  it("a worker nobody named is called by its task's first line, said once", () => {
    const prompt = "# Chunk 3/13: Matching\n\n## Working directory\nYour project root is: `C:/tmp/autobuild-c3`";
    _setWorkClaimsForTest({
      dir: join(repo, "..", "holders"),
      readOp: (id) => ({ id, lane: id === "op-chat" ? "interactive" : "agent", status: "running", task: prompt, canonical: { leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() } }) as unknown as Op,
    });
    recordClaims({ sessionId: "agent-c3", opId: "op-c3", paths: [join(repo, "src", "match.ts")], source: "written" });
    const row = workClaimRows().find((r) => r.sessionId === "agent-c3")!;
    expect(row.displayName).toBe("Chunk 3/13: Matching");
    expect(row.task).toBe("");
    expect(taskTitle("\n\n  > quoted first\nsecond")).toBe("quoted first");
    expect(taskTitle("")).toBe("");
    // A chat keeps its message under its title; a row named after its own task does not repeat it.
    recordClaims({ sessionId: "chat-a", opId: "op-chat", paths: [join(repo, "docs", "a.md")], source: "written", displayName: "Label checker" });
    expect(workClaimRows().find((r) => r.sessionId === "chat-a")!.task).toContain("Chunk 3/13: Matching");
  });
});
