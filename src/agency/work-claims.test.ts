import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../ops/types.js";
import { locateInRepo } from "./repo-locate.js";
import { registerRunNameProbe } from "./running-workers.js";
import {
  CHAT_IDLE_HOLD_MS, RECENT_MS, WORKER_START_GRACE_MS, findClashes, liveHolders, noteSessionOp, recordClaims, touchHolders,
  _resetWorkClaimsForTest, _setWorkClaimsForTest,
} from "./work-claims.js";
import { noteRunFinished, _resetFinishedNotesForTest } from "./finished-note.js";
import { clearSessionOwner, registerChildSessionOwner, registerSessionOwner } from "../browser/session-owner-registry.js";
import { notesSince, postNote, _resetHandoverNotesForTest, _setHandoverNotesForTest } from "./handover-notes.js";

let root: string;
let main: string;
let wt: string;
let holders: string;
let clock = 0;
const ops = new Map<string, Partial<Op>>();

/** A repo with a main checkout and one worktree, laid out as git does it. */
function makeRepo(): void {
  main = join(root, "repo");
  mkdirSync(join(main, ".git", "worktrees", "wt1"), { recursive: true });
  writeFileSync(join(main, ".git", "worktrees", "wt1", "commondir"), "../..\n");
  wt = join(root, "wt1");
  mkdirSync(join(wt, "src", "voice"), { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt1")}\n`);
  mkdirSync(join(main, "src", "voice"), { recursive: true });
}

// Lease expiry is judged on the real clock (canonical-loop/lease.ts), not the test clock.
function op(id: string, lane: Op["lane"], status: Op["status"], task: string, leaseExpiresAt?: string): void {
  ops.set(id, { id, lane, status, task, ...(leaseExpiresAt ? { canonical: { leaseExpiresAt } as Op["canonical"] } : {}) });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-claims-"));
  holders = join(root, "holders");
  makeRepo();
  clock = Date.parse("2026-11-09T12:00:00Z");
  ops.clear();
  _setWorkClaimsForTest({ dir: holders, clock: () => clock, readOp: (id) => (ops.get(id) as Op) ?? null });
});
afterEach(() => _resetWorkClaimsForTest());

// Shop Helper, 2026-11-28: two build workers paused before a restart stayed
// "working now" in the panel, with same-files warnings against their own
// build's reviewer, though nothing could ever run them again.
describe("a worker paused before this server started", () => {
  const file = () => join(main, "src", "voice", "stt.ts");

  it("is no longer working: it reads as lately, then gone, and raises no clash as a live agent", () => {
    op("op-old", "agent", "paused", "Chunk 1/10: Project skeleton");
    recordClaims({ sessionId: "agent-old", opId: "op-old", paths: [file()], source: "written" });
    // Paused in this server's lifetime: it can still be resumed here.
    _setWorkClaimsForTest({ serverStartedAt: clock - 60_000 });
    expect(liveHolders().find((h) => h.sessionId === "agent-old")?.state).toBe("active");
    // The server restarted after the pause.
    _setWorkClaimsForTest({ serverStartedAt: clock + 60_000 });
    expect(liveHolders().find((h) => h.sessionId === "agent-old")?.state).toBe("recent");
    clock += RECENT_MS + 1;
    expect(liveHolders().find((h) => h.sessionId === "agent-old")).toBeUndefined();
  });

  it("a chat's paused turn still counts: it is the user's to resume", () => {
    op("op-chat", "interactive", "paused", "fix the voice pipeline");
    recordClaims({ sessionId: "chat-paused", opId: "op-chat", paths: [file()], source: "written" });
    _setWorkClaimsForTest({ serverStartedAt: clock + 60_000 });
    expect(liveHolders().find((h) => h.sessionId === "chat-paused")?.state).toBe("active");
  });
});

describe("repo placement", () => {
  it("puts the main checkout and its worktree in one coordination space", () => {
    const a = locateInRepo(join(main, "src", "voice", "stt.ts"));
    const b = locateInRepo(join(wt, "src", "voice", "stt.ts"));
    expect(a?.repoKey).toBe(b?.repoKey);
    expect(a?.rel).toBe("src/voice/stt.ts");
    expect(b?.rel).toBe("src/voice/stt.ts");
    expect(a?.checkout).not.toBe(b?.checkout);
  });

  it("falls back to the session's folder outside any repo, and to nothing elsewhere", () => {
    const loose = join(root, "loose");
    mkdirSync(loose, { recursive: true });
    expect(locateInRepo(join(loose, "a.txt"))).toBeNull();
    expect(locateInRepo(join(loose, "a.txt"), loose)).toMatchObject({ rel: "a.txt" });
  });
});

describe("claims between parallel agents", () => {
  it("a worker in a worktree and a chat in the main folder see each other's files", () => {
    op("op-w", "agent", "running", "Fix STT latency", new Date(Date.now() + 60_000).toISOString());
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(wt, "src", "voice", "stt.ts")], source: "written" });

    const clashes = findClashes("chat-a", [join(main, "src", "voice", "stt.ts")]);
    expect(clashes).toHaveLength(1);
    expect(clashes[0]).toMatchObject({ path: "src/voice/stt.ts", sameCheckout: false });
    expect(clashes[0].other).toMatchObject({ kind: "worker", state: "active", task: "Fix STT latency" });
    expect(findClashes("agent-1", [join(wt, "src", "voice", "stt.ts")])).toEqual([]);
  });

  // The filter sat only in the panel's namedHolders: the merge overlap check,
  // the other-agents block and findClashes still saw the dead worktree's claim.
  it("a claim whose worktree path now belongs to another repo holds nothing anywhere", () => {
    op("op-w", "agent", "running", "Fix STT latency", new Date(Date.now() + 60_000).toISOString());
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(wt, "src", "voice", "stt.ts")], source: "written" });
    expect(findClashes("chat-a", [join(main, "src", "voice", "stt.ts")])).toHaveLength(1);

    // The worktree is removed and another repo is cloned at its path.
    const other = join(root, "other");
    mkdirSync(join(other, ".git"), { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${join(other, ".git")}\n`);
    expect(liveHolders().find((h) => h.sessionId === "agent-1")).toBeUndefined();
    expect(findClashes("chat-a", [join(main, "src", "voice", "stt.ts")])).toEqual([]);
  });

  it("a declared folder covers every file under it, and nothing beside it", () => {
    op("op-a", "interactive", "running", "rework voice", new Date(Date.now() + 60_000).toISOString());
    recordClaims({ sessionId: "chat-a", opId: "op-a", paths: [join(main, "src", "voice")], source: "declared" });
    expect(findClashes("chat-b", [join(main, "src", "voice", "vad.ts")])[0]).toMatchObject({ sameCheckout: true, claim: { source: "declared" } });
    expect(findClashes("chat-b", [join(main, "src", "voiceover.ts")])).toEqual([]);
  });

  it("a chat holds its claims between messages, then only lately, then not at all", () => {
    op("op-a", "interactive", "completed", "edit");
    recordClaims({ sessionId: "chat-a", opId: "op-a", paths: [join(main, "x.ts")], source: "written" });
    expect(liveHolders()[0].state).toBe("idle");
    clock += CHAT_IDLE_HOLD_MS + 1;
    expect(liveHolders()[0].state).toBe("recent");
    clock += RECENT_MS;
    expect(liveHolders()).toEqual([]);
    expect(readdirSync(holders)).toEqual([]);
  });

  it("a worker whose lease lapsed is no longer working", () => {
    op("op-w", "agent", "running", "w", new Date(Date.now() - 1).toISOString());
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(wt, "y.ts")], source: "written" });
    expect(liveHolders()[0]).toMatchObject({ kind: "worker", state: "recent" });
  });

  // Three workers whose briefs opened with the same paragraph all showed as
  // "How this harness works (not part of the problem): your harne", and each
  // one's warning read "same files as" that title twice (2026-12-23).
  it("a spawned run holds its claims under its own name, not its brief's first line", () => {
    const BRIEF = "How this harness works (not part of the problem): your harness work folder is an empty scratch folder.\n\nFix the sign-out race.";
    const names: Record<string, string> = { "agent-1": "worker S-0b83f8", "agent-2": "worker S-0ad712" };
    registerRunNameProbe((sessionId) => names[sessionId]);
    try {
      for (const [n, session] of ["agent-1", "agent-2", "agent-3"].entries()) {
        op(`op-w${n}`, "agent", "running", BRIEF, new Date(Date.now() + 60_000).toISOString());
        recordClaims({ sessionId: session, opId: `op-w${n}`, paths: [join(wt, "y.ts")], source: "written" });
      }
      const named = Object.fromEntries(liveHolders().map((h) => [h.sessionId, h.displayName]));
      expect(named["agent-1"]).toBe("worker S-0b83f8");
      expect(named["agent-2"]).toBe("worker S-0ad712");
      // A run nothing names (one from before a restart) keeps its task's first line.
      expect(named["agent-3"]).toBe("How this harness works (not part of the problem): your harne");
      // The name found later replaces the task title an earlier claim recorded.
      names["agent-3"] = "worker S-1a652d";
      recordClaims({ sessionId: "agent-3", opId: "op-w2", paths: [join(wt, "z.ts")], source: "written" });
      expect(liveHolders().find((h) => h.sessionId === "agent-3")?.displayName).toBe("worker S-1a652d");
    } finally {
      registerRunNameProbe(() => undefined);
    }
  });

  it("a new turn makes a chat current again", () => {
    op("op-1", "interactive", "completed", "first");
    recordClaims({ sessionId: "chat-a", opId: "op-1", paths: [join(main, "x.ts")], source: "written" });
    clock += CHAT_IDLE_HOLD_MS + 1;
    op("op-2", "interactive", "running", "second", new Date(Date.now() + 60_000).toISOString());
    touchHolders("chat-a", "op-2", "Voice chat");
    expect(liveHolders()[0]).toMatchObject({ state: "active", displayName: "Voice chat", task: "second" });
  });

  // A build lead's card read "(Sent by the app, not typed by the user: a build
  // decision is waiting.)" in the AGENTS panel (label-check-sol, 2026-11-25).
  it("a turn the app started keeps the task the user typed", () => {
    op("op-1", "interactive", "completed", "Build Label Check for the hackathon");
    recordClaims({ sessionId: "chat-a", opId: "op-1", paths: [join(main, "x.ts")], source: "written" });
    op("op-2", "interactive", "running", "(Sent by the app, not typed by the user: a build decision is waiting.)\n\nDecision bd-1", new Date(Date.now() + 60_000).toISOString());
    touchHolders("chat-a", "op-2");
    recordClaims({ sessionId: "chat-a", opId: "op-2", paths: [join(main, "y.ts")], source: "written" });
    expect(liveHolders()[0]).toMatchObject({ state: "active", task: "Build Label Check for the hackathon" });
  });
});

describe("a chat and the agents it started", () => {
  it("a build worker editing the chat's files is not a clash; another chat's worker still is", () => {
    op("op-w", "agent", "running", "Chunk 1/13: App skeleton", new Date(Date.now() + 60_000).toISOString());
    registerChildSessionOwner("agent-chunk-1", "chat-a");
    recordClaims({ sessionId: "agent-chunk-1", opId: "op-w", paths: [join(main, "package.json")], source: "written" });
    try {
      expect(findClashes("chat-a", [join(main, "package.json")])).toEqual([]);
      expect(findClashes("chat-b", [join(main, "package.json")])).toHaveLength(1);
    } finally {
      clearSessionOwner("agent-chunk-1");
    }
    // The holder recorded whose errand it was: once the run's record goes (or
    // in a process that never ran it) the claim is still the chat's own.
    expect(findClashes("chat-a", [join(main, "package.json")])).toEqual([]);
    expect(findClashes("chat-b", [join(main, "package.json")])).toHaveLength(1);
  });

  // Habit tracker, 2026-12-16: a job run drives a browser of its own, and the
  // chat that resumed the build was warned its own fix worker was "changing
  // the same files as this chat".
  it("a worker on a browser of its own still works for the chat that started it", () => {
    op("op-w", "agent", "running", "Finish fix 1: unlucky findings", new Date(Date.now() + 60_000).toISOString());
    registerChildSessionOwner("agent-fix-1", "chat-a");
    registerSessionOwner("agent-fix-1", { browserSessionId: "agent-fix-1" });
    try {
      recordClaims({ sessionId: "agent-fix-1", opId: "op-w", paths: [join(main, "src", "storage.ts")], source: "written" });
      expect(findClashes("chat-a", [join(main, "src", "storage.ts")])).toEqual([]);
      expect(findClashes("agent-fix-1", [join(main, "src", "storage.ts")])).toEqual([]);
    } finally {
      clearSessionOwner("agent-fix-1");
    }
  });

  it("a new op on a reused session id does not inherit the last one's errand", () => {
    op("op-1", "agent", "running", "Chunk 1", new Date(Date.now() + 60_000).toISOString());
    registerChildSessionOwner("agent-x", "chat-a");
    recordClaims({ sessionId: "agent-x", opId: "op-1", paths: [join(main, "a.ts")], source: "written" });
    clearSessionOwner("agent-x");
    op("op-2", "agent", "running", "Something else", new Date(Date.now() + 60_000).toISOString());
    touchHolders("agent-x", "op-2");
    expect(findClashes("chat-a", [join(main, "a.ts")])).toHaveLength(1);
  });
});

describe("a worker's area declared when it is spawned", () => {
  it("is held as a working agent's before it has run a tool, then follows its op", () => {
    recordClaims({ sessionId: "agent-9", kind: "worker", paths: [join(wt, "src", "voice")], source: "declared" });
    expect(liveHolders()[0]).toMatchObject({ kind: "worker", state: "active" });
    expect(findClashes("chat-a", [join(main, "src", "voice", "vad.ts")])).toHaveLength(1);

    clock += WORKER_START_GRACE_MS + 1;
    expect(liveHolders()[0].state).toBe("recent");

    op("op-9", "agent", "running", "Rework voice", new Date(Date.now() + 60_000).toISOString());
    noteSessionOp("agent-9", "op-9");
    expect(liveHolders()[0]).toMatchObject({ state: "active", opId: "op-9", task: "Rework voice", kind: "worker" });
  });
});

describe("a run that ends", () => {
  beforeEach(() => { _resetFinishedNotesForTest(); _setHandoverNotesForTest({ dir: join(root, "notes") }); });
  afterEach(() => _resetHandoverNotesForTest());

  it("tells the others what it changed, once", () => {
    op("op-w", "agent", "running", "Fix STT latency", new Date(Date.now() + 60_000).toISOString());
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(wt, "src", "voice", "stt.ts")], source: "written" });
    noteRunFinished("agent-1");
    noteRunFinished("agent-1");
    const notes = notesSince(liveHolders()[0].repoKey);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: "finished", paths: ["src/voice/stt.ts"], text: "Finished: Fix STT latency. Changed 1 file(s) in wt1." });
  });

  it("says nothing more when its merge already announced it, or when it wrote nothing", () => {
    op("op-w", "agent", "running", "Fix STT latency", new Date(Date.now() + 60_000).toISOString());
    recordClaims({ sessionId: "agent-1", opId: "op-w", paths: [join(wt, "a.ts")], source: "written" });
    recordClaims({ sessionId: "agent-2", kind: "worker", paths: [join(wt, "b")], source: "declared" });
    const repoKey = liveHolders()[0].repoKey;
    postNote({ sessionId: "agent-1", displayName: "x", repoKey, paths: ["a.ts"], text: "Merged", kind: "merged" });
    noteRunFinished("agent-1");
    noteRunFinished("agent-2");
    expect(notesSince(repoKey).map((n) => n.kind)).toEqual(["merged"]);
  });
});

