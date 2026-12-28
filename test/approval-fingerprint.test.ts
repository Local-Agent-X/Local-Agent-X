import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  computeArgsFingerprint,
  getApprovalManager,
} from "../src/approval-manager.js";
import type { ServerEvent } from "../src/types.js";

// computeArgsFingerprint + cacheKeyFor (the cache key is exercised through the
// public ApprovalManager surface). The fingerprint keys the session
// auto-approve cache, so risk-bearing args MUST change it — otherwise a grant
// for one command/host/dir silently covers an unrelated, higher-risk call.

describe("computeArgsFingerprint", () => {
  describe("bash / shell binary extraction", () => {
    it("distinguishes two different binaries (git vs rm)", () => {
      const a = computeArgsFingerprint("bash", { command: "git status" });
      const b = computeArgsFingerprint("bash", { command: "rm -rf /" });
      expect(a).not.toBe(b);
    });

    it("strips leading env-var assignments but keeps the full command", () => {
      const withEnv = computeArgsFingerprint("bash", {
        command: "FOO=bar BAZ=qux git status",
      });
      const plain = computeArgsFingerprint("bash", { command: "git status" });
      expect(withEnv).toBe(plain);
      expect(withEnv).not.toBe(computeArgsFingerprint("bash", { command: "git" }));
    });

    it("strips a pathological env-prefix without catastrophic backtracking (ReDoS regression)", () => {
      // The old `/^(\s*\w+=\S+\s+)+/` backtracks exponentially on many
      // multi-space-separated assignments before a non-matching tail. The
      // token-split implementation is linear, so this returns immediately
      // rather than hanging the approval path.
      const command = "a=b  ".repeat(2000) + "git status";
      expect(computeArgsFingerprint("bash", { command }))
        .toBe(computeArgsFingerprint("bash", { command: "git status" }));
    });

    it("is case-insensitive on the tool name but preserves command case", () => {
      expect(computeArgsFingerprint("BASH", { command: "FOO=1 GIT status" }))
        .toBe(computeArgsFingerprint("bash", { command: "GIT status" }));
      expect(computeArgsFingerprint("bash", { command: "GIT status" }))
        .not.toBe(computeArgsFingerprint("bash", { command: "git status" }));
    });

    it("a missing or non-string command never shares a grant with a real one", () => {
      const real = computeArgsFingerprint("bash", { command: "ls" });
      expect(computeArgsFingerprint("bash", {})).not.toBe(real);
      expect(computeArgsFingerprint("bash", { command: 42 })).not.toBe(real);
    });

    // The fingerprint keys on the FULL command, so risk-bearing subcommands and
    // flags don't collapse together: a "remember for session" grant on a benign
    // `git log` must NOT auto-approve a destructive `git push --force`.
    it("`git log` and `git push --force` get distinct fingerprints", () => {
      const benign = computeArgsFingerprint("bash", { command: "git log" });
      const risky = computeArgsFingerprint("bash", {
        command: "git push --force",
      });
      expect(benign).not.toBe(risky);
    });
  });

  describe("write / edit / delete_file parent-dir extraction", () => {
    it("distinguishes two distinct parent directories", () => {
      const a = computeArgsFingerprint("write", { path: "/tmp/aaa/file.txt" });
      const b = computeArgsFingerprint("write", { path: "/tmp/bbb/file.txt" });
      expect(a).not.toBe(b);
    });

    it("maps two files in the same directory to the same fingerprint", () => {
      const a = computeArgsFingerprint("edit", { path: "/tmp/aaa/one.txt" });
      const b = computeArgsFingerprint("edit", { path: "/tmp/aaa/two.txt" });
      expect(a).toBe(b);
    });

    it("a missing path never shares a grant with a real one", () => {
      expect(computeArgsFingerprint("delete_file", {}))
        .not.toBe(computeArgsFingerprint("delete_file", { path: "/tmp/aaa/one.txt" }));
    });
  });

  describe("http_request / web_fetch hostname extraction", () => {
    it("distinguishes two distinct hosts", () => {
      const a = computeArgsFingerprint("http_request", {
        url: "https://evil.example.com/x",
      });
      const b = computeArgsFingerprint("http_request", {
        url: "https://good.example.com/x",
      });
      expect(a).not.toBe(b);
    });

    it("ignores path/query — same host is the same fingerprint", () => {
      const a = computeArgsFingerprint("web_fetch", {
        url: "https://api.example.com/a?z=1",
      });
      const b = computeArgsFingerprint("web_fetch", {
        url: "https://api.example.com/b",
      });
      expect(a).toBe(b);
    });

    it("an unparseable or missing url never shares a grant with a real host", () => {
      const real = computeArgsFingerprint("http_request", { url: "https://example.com/" });
      expect(computeArgsFingerprint("http_request", { url: "not a url" })).not.toBe(real);
      expect(computeArgsFingerprint("http_request", {})).not.toBe(real);
    });
  });

  describe("browser action + fallthrough", () => {
    it("keys on the browser action", () => {
      expect(
        computeArgsFingerprint("browser", { action: "click" }),
      ).not.toBe(computeArgsFingerprint("browser", { action: "navigate" }));
    });

    it("keys an unknown tool on its exact arguments, never '*'", () => {
      expect(computeArgsFingerprint("some_unknown_tool", { x: 1 })).not.toBe("*");
      expect(computeArgsFingerprint("some_unknown_tool", { x: 1 }))
        .not.toBe(computeArgsFingerprint("some_unknown_tool", { x: 2 }));
    });
  });
});

describe("ApprovalManager auto-approve cache keying (cacheKey via public surface)", () => {
  let mgr: ReturnType<typeof getApprovalManager>;
  const SESSION = "sess-fp-test";

  // Drives a full request → resolve(remember) → re-request cycle and reports
  // whether the second request was auto-approved by the session cache.
  async function grantAndCheck(
    first: { toolName: string; args: Record<string, unknown> },
    second: { toolName: string; args: Record<string, unknown> },
  ): Promise<boolean> {
    const events: ServerEvent[] = [];
    const emit = (e: ServerEvent) => events.push(e);

    const p1 = mgr.requestApproval({
      asks: [{ kind: "tool-card" }],
      toolName: first.toolName,
      toolCallId: "tc1",
      sessionId: SESSION,
      context: "ctx",
      args: first.args,
      emit,
    });
    const requested = events.find((e) => e.type === "approval_requested") as
      | (ServerEvent & { approvalId: string })
      | undefined;
    expect(requested).toBeTruthy();
    // Approve AND remember for the session.
    mgr.resolveApproval(requested!.approvalId, true, true);
    expect(await p1).toBe(true);

    // Second call: if the cache key matches, requestApproval short-circuits and
    // returns an already-resolved promise (true) with NO new
    // approval_requested event. If it does NOT match, it registers a pending
    // approval (emitting approval_requested) whose promise stays unresolved
    // until timeout — so we must not await it unconditionally.
    const before = events.length;
    const p2 = mgr.requestApproval({
      asks: [{ kind: "tool-card" }],
      toolName: second.toolName,
      toolCallId: "tc2",
      sessionId: SESSION,
      context: "ctx",
      args: second.args,
      emit,
    });
    const newRequest = events
      .slice(before)
      .some((e) => e.type === "approval_requested");

    if (newRequest) {
      // Not auto-approved: a fresh prompt was emitted. Tear down the pending
      // approval so its promise resolves (false) and nothing leaks.
      mgr.clearSession(SESSION);
      await p2;
      return false;
    }
    // No new prompt → must have been an immediate auto-approval.
    return (await p2) === true;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    mgr = getApprovalManager();
    mgr.clearSession(SESSION);
  });

  afterEach(() => {
    mgr.clearSession(SESSION);
    vi.useRealTimers();
  });

  it("auto-approves the identical command after a remembered grant", async () => {
    expect(
      await grantAndCheck(
        { toolName: "bash", args: { command: "git status" } },
        { toolName: "bash", args: { command: "git status" } },
      ),
    ).toBe(true);
  });

  it("does NOT auto-approve a different binary (rm) after granting git", async () => {
    expect(
      await grantAndCheck(
        { toolName: "bash", args: { command: "git status" } },
        { toolName: "bash", args: { command: "rm -rf /" } },
      ),
    ).toBe(false);
  });

  it("does NOT auto-approve a different host after granting one host", async () => {
    expect(
      await grantAndCheck(
        { toolName: "http_request", args: { url: "https://a.example.com/x" } },
        { toolName: "http_request", args: { url: "https://b.example.com/x" } },
      ),
    ).toBe(false);
  });

  // Because the fingerprint is the full command, a remembered grant on a benign
  // `git log` does NOT auto-approve a destructive `git push --force`.
  it("granting `git log` does NOT auto-approve `git push --force`", async () => {
    expect(
      await grantAndCheck(
        { toolName: "bash", args: { command: "git log" } },
        { toolName: "bash", args: { command: "git push --force" } },
      ),
    ).toBe(false);
  });
});

describe("ApprovalManager.resolveApproval — timeout is never cached as approved", () => {
  let mgr: ReturnType<typeof getApprovalManager>;
  const SESSION = "sess-timeout-test";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    mgr = getApprovalManager();
    mgr.clearSession(SESSION);
  });

  afterEach(() => {
    mgr.clearSession(SESSION);
    vi.useRealTimers();
  });

  it("resolves a timed-out approval to false and does not auto-approve later", async () => {
    const events: ServerEvent[] = [];
    const emit = (e: ServerEvent) => events.push(e);

    const p1 = mgr.requestApproval({
      asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc1",
      sessionId: SESSION,
      context: "ctx",
      args: { command: "git status" },
      emit,
    });

    // Fast-forward past APPROVAL_TIMEOUT_MS (5 min).
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(await p1).toBe(false);
    expect(events.some((e) => e.type === "approval_timeout")).toBe(true);

    // A timed-out approval must NOT be remembered as APPROVED. The next
    // identical re-issue within the turn is auto-declined (false) WITHOUT a
    // new card — this is the runaway guard (a re-issued declined destructive
    // call must not keep spawning fresh approval prompts).
    const before = events.length;
    expect(
      await mgr.requestApproval({
        asks: [{ kind: "tool-card" }],
        toolName: "bash",
        toolCallId: "tc2",
        sessionId: SESSION,
        context: "ctx",
        args: { command: "git status" },
        emit,
      }),
    ).toBe(false);
    expect(
      events.slice(before).some((e) => e.type === "approval_requested"),
    ).toBe(false);

    // A fresh user turn clears suppression: an identical request prompts
    // again (and is still NOT auto-approved — resolves false on clearSession).
    mgr.clearDeclines(SESSION);
    const before2 = events.length;
    const p3 = mgr.requestApproval({
      asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc3",
      sessionId: SESSION,
      context: "ctx",
      args: { command: "git status" },
      emit,
    });
    expect(
      events.slice(before2).some((e) => e.type === "approval_requested"),
    ).toBe(true);

    mgr.clearSession(SESSION);
    expect(await p3).toBe(false);
  });

  it("resolveApproval on a timed-out (already-deleted) id returns false / no-op", async () => {
    const events: ServerEvent[] = [];
    const emit = (e: ServerEvent) => events.push(e);

    const p1 = mgr.requestApproval({
      asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc1",
      sessionId: SESSION,
      context: "ctx",
      args: { command: "git status" },
      emit,
    });
    const requested = events.find((e) => e.type === "approval_requested") as
      | (ServerEvent & { approvalId: string })
      | undefined;
    expect(requested).toBeTruthy();

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(await p1).toBe(false);

    // Late resolve attempt: the pending entry is gone, so this is a no-op and
    // crucially cannot retroactively cache the (tool,args) as approved.
    const accepted = mgr.resolveApproval(requested!.approvalId, true, true);
    expect(accepted).toBe(false);

    // Confirm no auto-approval leaked in. Within the turn an identical
    // re-issue is auto-declined (false). After clearDeclines (new user turn)
    // it re-prompts again — and still resolves false, never auto-approved.
    expect(
      await mgr.requestApproval({
        asks: [{ kind: "tool-card" }],
        toolName: "bash",
        toolCallId: "tc3",
        sessionId: SESSION,
        context: "ctx",
        args: { command: "git status" },
        emit,
      }),
    ).toBe(false);

    mgr.clearDeclines(SESSION);
    const before = events.length;
    const p2 = mgr.requestApproval({
      asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc4",
      sessionId: SESSION,
      context: "ctx",
      args: { command: "git status" },
      emit,
    });
    expect(
      events.slice(before).some((e) => e.type === "approval_requested"),
    ).toBe(true);

    mgr.clearSession(SESSION);
    expect(await p2).toBe(false);
  });
});
