import { describe, it, expect } from "vitest";
import * as path from "node:path";
import {
  computeArgsFingerprint,
  getApprovalManager,
  isDestructiveCommand,
  destructiveOperationReason,
  applyIrreversibleFloor,
} from "./approval-manager.js";
import { classifyToolRisk } from "./autonomy/risk.js";
import type { ServerEvent } from "./types.js";

describe("applyIrreversibleFloor", () => {
  const rmrf = { command: "rm -rf build" };
  const forcePush = { command: "git push --force origin main" };

  it("upgrades allow → ask for a truly-irreversible shell op", () => {
    expect(applyIrreversibleFloor("allow", "bash", rmrf)).toBe("ask");
    expect(applyIrreversibleFloor("allow", "bash", forcePush)).toBe("ask");
    expect(applyIrreversibleFloor("allow", "bash", { command: "dd of=/dev/sda" })).toBe("ask");
  });

  it("upgrades allow-with-rollback → ask (its git-stash net can't undo these)", () => {
    expect(applyIrreversibleFloor("allow-with-rollback", "bash", rmrf)).toBe("ask");
  });

  it("leaves a non-destructive command alone", () => {
    expect(applyIrreversibleFloor("allow", "bash", { command: "ls -la" })).toBe("allow");
    expect(applyIrreversibleFloor("allow-with-rollback", "bash", { command: "git status" })).toBe("allow-with-rollback");
  });

  it("does NOT floor a recoverable destructive TOOL (delete_file → trash)", () => {
    // delete_file routes through the recycle bin, so it must not nag — only
    // unrecoverable shell text trips the floor.
    expect(applyIrreversibleFloor("allow", "delete_file", { path: "/tmp/x" })).toBe("allow");
  });

  it("never relaxes deny or re-floors an existing ask", () => {
    expect(applyIrreversibleFloor("deny", "bash", rmrf)).toBe("deny");
    expect(applyIrreversibleFloor("ask", "bash", rmrf)).toBe("ask");
  });
});

// Unique per-test session IDs so the singleton ApprovalManager doesn't bleed
// cache state across tests.
let _sid = 0;
function sid(label: string): string {
  return `test-${label}-${++_sid}-${process.hrtime.bigint().toString(36)}`;
}

const bashKey = (command: string) => computeArgsFingerprint("bash", { command });

describe("computeArgsFingerprint — bash/shell", () => {
  it("fingerprints the full command, not just the binary", () => {
    expect(bashKey("git status")).not.toBe(bashKey("git push origin main"));
    expect(bashKey("git push origin main")).not.toBe(bashKey("git push origin main --tags"));
  });

  it("does NOT collapse different subcommands of the same binary", () => {
    // A grant for a read-only `git log` must not auto-approve a destructive
    // `git push --force` / `git reset --hard` (the over-approval defect).
    const log = computeArgsFingerprint("bash", { command: "git log" });
    expect(computeArgsFingerprint("bash", { command: "git push --force" })).not.toBe(log);
    expect(computeArgsFingerprint("bash", { command: "git reset --hard" })).not.toBe(log);
  });

  it("git and rm produce different fingerprints", () => {
    const a = computeArgsFingerprint("bash", { command: "git status" });
    const b = computeArgsFingerprint("bash", { command: "rm -rf /" });
    expect(a).not.toBe(b);
  });

  it("strips leading env-var assignments", () => {
    expect(bashKey("FOO=bar git status")).toBe(bashKey("git status"));
    expect(bashKey("FOO=bar BAZ=qux git push")).toBe(bashKey("git push"));
  });

  it("normalizes surrounding and internal whitespace", () => {
    expect(bashKey("   ls   ")).toBe(bashKey("ls"));
    expect(bashKey("git   status")).toBe(bashKey("git status"));
  });

  it("retains pipes / chain operators (full command is the key)", () => {
    expect(bashKey("cat file|grep x")).not.toBe(bashKey("cat file"));
    expect(bashKey("ls && rm -rf /")).not.toBe(bashKey("ls"));
  });

  it("treats shell the same as bash", () => {
    expect(computeArgsFingerprint("shell", { command: "git status" })).toBe(bashKey("git status"));
  });
});

describe("computeArgsFingerprint — file path tools", () => {
  it("uses parent directory of resolved path", () => {
    const fp = computeArgsFingerprint("write", { path: "/Users/x/Documents/foo.txt" });
    expect(fp).toContain(JSON.stringify(path.dirname(path.resolve("/Users/x/Documents/foo.txt"))));
  });

  it("different parent dirs produce different fingerprints", () => {
    const docs = computeArgsFingerprint("write", { path: "/Users/x/Documents/a.txt" });
    const ssh = computeArgsFingerprint("write", { path: "/Users/x/.ssh/id_rsa" });
    expect(docs).not.toBe(ssh);
  });

  it("same parent dir produces same fingerprint across files", () => {
    const a = computeArgsFingerprint("write", { path: "/Users/x/Documents/a.txt" });
    const b = computeArgsFingerprint("write", { path: "/Users/x/Documents/b.txt" });
    expect(a).toBe(b);
  });

  it("edit and delete_file behave like write", () => {
    const w = computeArgsFingerprint("write", { path: "/tmp/foo.txt" });
    const e = computeArgsFingerprint("edit", { path: "/tmp/foo.txt" });
    const d = computeArgsFingerprint("delete_file", { path: "/tmp/foo.txt" });
    expect(w).toBe(e);
    expect(e).toBe(d);
  });

  it("a write's content is its payload, not its scope", () => {
    expect(computeArgsFingerprint("write", { path: "/tmp/a/x.txt", content: "one" }))
      .toBe(computeArgsFingerprint("write", { path: "/tmp/a/y.txt", content: "two" }));
  });
});

describe("computeArgsFingerprint — network tools", () => {
  it("uses the host, not the path or query", () => {
    expect(computeArgsFingerprint("http_request", { url: "https://example.com/foo" }))
      .toBe(computeArgsFingerprint("http_request", { url: "https://example.com/bar?q=1", method: "POST", body: "x" }));
    expect(computeArgsFingerprint("web_fetch", { url: "https://example.com/bar?q=1" }))
      .toBe(computeArgsFingerprint("web_fetch", { url: "https://example.com/" }));
  });

  it("different hosts produce different fingerprints", () => {
    const a = computeArgsFingerprint("http_request", { url: "https://example.com/x" });
    const b = computeArgsFingerprint("http_request", { url: "https://attacker.com/x" });
    expect(a).not.toBe(b);
  });

  it("a malformed url keys on itself, never on another call's host", () => {
    expect(computeArgsFingerprint("http_request", { url: "garbage url" }))
      .not.toBe(computeArgsFingerprint("http_request", { url: "other garbage" }));
    expect(computeArgsFingerprint("http_request", { url: "garbage url" }))
      .not.toBe(computeArgsFingerprint("http_request", { url: "https://example.com/" }));
  });
});

describe("computeArgsFingerprint — browser", () => {
  it("different actions produce different fingerprints", () => {
    const a = computeArgsFingerprint("browser", { action: "click" });
    const b = computeArgsFingerprint("browser", { action: "navigate" });
    expect(a).not.toBe(b);
  });

  it("a navigation is scoped by the site it opens", () => {
    expect(computeArgsFingerprint("browser", { action: "navigate", url: "https://a.example/" }))
      .not.toBe(computeArgsFingerprint("browser", { action: "navigate", url: "https://b.example/" }));
  });
});

describe("computeArgsFingerprint — default", () => {
  it("a tool with no declared scope is keyed on its exact arguments, never '*'", () => {
    expect(computeArgsFingerprint("memory_save", { content: "hello" })).not.toBe("*");
    expect(computeArgsFingerprint("some_unknown_tool", { foo: 1, bar: 2 })).not.toBe("*");
    expect(computeArgsFingerprint("memory_save", { content: "hello" }))
      .not.toBe(computeArgsFingerprint("memory_save", { content: "totally different" }));
    expect(computeArgsFingerprint("some_unknown_tool", { foo: 1, bar: 2 }))
      .toBe(computeArgsFingerprint("some_unknown_tool", { bar: 2, foo: 1 }));
  });
});

describe("computeArgsFingerprint — stability", () => {
  it("returns the same value across repeated calls (no Date.now / no random)", () => {
    const inputs: Array<[string, Record<string, unknown>]> = [
      ["bash", { command: "git status" }],
      ["bash", { command: "FOO=bar rm -rf /" }],
      ["write", { path: "/Users/x/Documents/foo.txt" }],
      ["http_request", { url: "https://example.com/x" }],
      ["browser", { action: "click" }],
      ["memory_save", { content: "hi" }],
    ];
    for (const [tool, args] of inputs) {
      const a = computeArgsFingerprint(tool, args);
      const b = computeArgsFingerprint(tool, args);
      const c = computeArgsFingerprint(tool, args);
      expect(a).toBe(b);
      expect(b).toBe(c);
    }
  });
});

// ---------------------------------------------------------------------------
// Integration tests against the singleton ApprovalManager. We drive
// requestApproval directly, watch the `approval_requested` emit for the id,
// then call resolveApproval. Per-test session IDs keep the cache isolated.
// ---------------------------------------------------------------------------

interface Captured {
  events: ServerEvent[];
  lastApprovalId: string | null;
}

function captureEmit(): { emit: (e: ServerEvent) => void; cap: Captured } {
  const cap: Captured = { events: [], lastApprovalId: null };
  return {
    cap,
    emit: (e: ServerEvent) => {
      cap.events.push(e);
      if (e.type === "approval_requested") cap.lastApprovalId = e.approvalId;
    },
  };
}

describe("ApprovalManager — scope tightness", () => {
  it("bash: approving `git status` does NOT auto-resolve `rm -rf /`", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("scope-bash");

    // First: request approval for `git status`, click "always allow".
    const { emit: e1, cap: c1 } = captureEmit();
    const p1 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-1",
      sessionId,
      context: "",
      args: { command: "git status" },
      emit: e1,
    });
    expect(c1.lastApprovalId).toBeTruthy();
    expect(mgr.resolveApproval(c1.lastApprovalId!, true, true)).toBe(true);
    await expect(p1).resolves.toBe(true);

    // Second: request approval for `rm -rf /`. Must NOT short-circuit.
    const { emit: e2, cap: c2 } = captureEmit();
    let resolved2 = false;
    const p2 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-2",
      sessionId,
      context: "",
      args: { command: "rm -rf /" },
      emit: e2,
    }).then((v) => { resolved2 = true; return v; });

    // Flush microtasks to confirm it's actually pending, not already settled.
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved2).toBe(false);
    expect(c2.lastApprovalId).toBeTruthy();
    expect(c2.lastApprovalId).not.toBe(c1.lastApprovalId);

    // Now approve the rm; both fingerprints should live in the cache.
    expect(mgr.resolveApproval(c2.lastApprovalId!, true, true)).toBe(true);
    await expect(p2).resolves.toBe(true);

    // Third: re-running the identical `rm -rf /` should short-circuit (cache hit).
    const { emit: e3, cap: c3 } = captureEmit();
    const p3 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-3",
      sessionId,
      context: "",
      args: { command: "rm -rf /" },
      emit: e3,
    });
    await expect(p3).resolves.toBe(true);
    // No new approval_requested event — short-circuit returns synchronously.
    expect(c3.events.filter((e) => e.type === "approval_requested")).toHaveLength(0);

    mgr.clearSession(sessionId);
  });

  it("write: approving ~/Documents does NOT auto-resolve ~/.ssh", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("scope-write");

    const { emit: e1, cap: c1 } = captureEmit();
    const p1 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "write",
      toolCallId: "tc-1",
      sessionId,
      context: "",
      args: { path: "/Users/x/Documents/a.txt" },
      emit: e1,
    });
    expect(c1.lastApprovalId).toBeTruthy();
    mgr.resolveApproval(c1.lastApprovalId!, true, true);
    await expect(p1).resolves.toBe(true);

    const { emit: e2, cap: c2 } = captureEmit();
    let resolved2 = false;
    const p2 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "write",
      toolCallId: "tc-2",
      sessionId,
      context: "",
      args: { path: "/Users/x/.ssh/id_rsa" },
      emit: e2,
    }).then((v) => { resolved2 = true; return v; });

    await Promise.resolve();
    await Promise.resolve();
    expect(resolved2).toBe(false);
    expect(c2.lastApprovalId).toBeTruthy();

    mgr.resolveApproval(c2.lastApprovalId!, false);
    await expect(p2).resolves.toBe(false);

    mgr.clearSession(sessionId);
  });
});

describe("ApprovalManager — same-command cache hit", () => {
  it("bash: approving `git status` auto-resolves an identical `git status` but re-prompts `git push`", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("hit-bash");

    const { emit: e1, cap: c1 } = captureEmit();
    const p1 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-1",
      sessionId,
      context: "",
      args: { command: "git status" },
      emit: e1,
    });
    mgr.resolveApproval(c1.lastApprovalId!, true, true);
    await expect(p1).resolves.toBe(true);

    // Identical command → cache hit, resolves immediately, no new prompt.
    const { emit: e2, cap: c2 } = captureEmit();
    const p2 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-2",
      sessionId,
      context: "",
      args: { command: "git status" },
      emit: e2,
    });
    await expect(p2).resolves.toBe(true);
    expect(c2.events.filter((e) => e.type === "approval_requested")).toHaveLength(0);

    // Different subcommand → no cache hit, must re-prompt (the over-approval fix).
    const { emit: e3, cap: c3 } = captureEmit();
    let resolved3 = false;
    const p3 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-3",
      sessionId,
      context: "",
      args: { command: "git push origin main" },
      emit: e3,
    }).then((v) => { resolved3 = true; return v; });
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved3).toBe(false);
    expect(c3.events.filter((e) => e.type === "approval_requested")).toHaveLength(1);
    mgr.resolveApproval(c3.lastApprovalId!, false, false);
    await expect(p3).resolves.toBe(false);

    mgr.clearSession(sessionId);
  });
});

describe("isDestructiveCommand — process_start/process_restart parity (H2)", () => {
  // Regression for the silent-RCE gap: the matcher early-returned null unless
  // the tool was bash/shell, so process_start({command:"git push
  // --force"}) ran SILENTLY on the Normal profile while the identical bash
  // forced an unskippable confirm. The defense is now keyed on the spawn
  // primitive — process_start spawns the same /bin/bash -c <command>.
  it("flags git force-push via process_start (was silently allowed)", () => {
    expect(isDestructiveCommand("process_start", { command: "git push --force origin main" }))
      .not.toBeNull();
  });

  it("gives process_start the SAME reason as bash for the identical command", () => {
    const cmd = "git push --force origin main";
    expect(isDestructiveCommand("process_start", { command: cmd }))
      .toBe(isDestructiveCommand("bash", { command: cmd }));
  });

  it("flags git reset --hard and git clean -fdx via process_start", () => {
    expect(isDestructiveCommand("process_start", { command: "git reset --hard HEAD~50" }))
      .not.toBeNull();
    expect(isDestructiveCommand("process_start", { command: "git clean -fdx" })).not.toBeNull();
  });

  it("flags the same via process_restart", () => {
    expect(isDestructiveCommand("process_restart", { command: "git push --force origin main" }))
      .not.toBeNull();
  });

  it("returns null for a benign process_start command", () => {
    expect(isDestructiveCommand("process_start", { command: "ls" })).toBeNull();
    expect(isDestructiveCommand("process_restart", { command: "npm run dev" })).toBeNull();
  });

  it("forces an irreversible confirm for a destructive process_start", () => {
    expect(destructiveOperationReason("process_start", { command: "git push --force origin main" }))
      .not.toBeNull();
  });
});

describe("destructiveOperationReason — the detector", () => {
  // Detection feeds RECLASSIFICATION: a hit is re-decided under the profile's
  // destructive tier (Normal asks, Power/Autonomous allow — the profile table
  // is the source of truth, there is no confirm floor above it). These tests
  // pin what counts as a destructive operation.
  it("detects destructive non-shell tools by risk class", () => {
    // Sanity: confirm the taxonomy classes these as "destructive" (the key the
    // floor reads). If a future re-class changes this, the floor coverage moves
    // with it — and this assertion flags the change.
    for (const tool of ["delete_file", "process_kill", "memory_forget", "marketplace_install"]) {
      expect(classifyToolRisk(tool)).toBe("destructive");
    }

    expect(destructiveOperationReason("delete_file", { path: "/x" })).toMatch(/delete_file/);
    expect(destructiveOperationReason("process_kill", { pid: 123 })).toMatch(/process_kill/);
    expect(destructiveOperationReason("memory_forget", { id: "m1" })).toMatch(/memory_forget/);
    expect(destructiveOperationReason("marketplace_install", { name: "pack" })).toMatch(/marketplace_install/);
  });

  it("preserves the shell-text floor", () => {
    // Identical reasons to isDestructiveCommand — the wrapper passes them through.
    expect(destructiveOperationReason("bash", { command: "rm -rf /tmp/x" }))
      .toBe(isDestructiveCommand("bash", { command: "rm -rf /tmp/x" }));
    expect(destructiveOperationReason("bash", { command: "rm -rf /tmp/x" })).toBeTruthy();
    // A benign shell command is NOT a shell-pattern hit; bash itself is risk
    // class "shell", not "destructive", so it falls through to null.
    expect(destructiveOperationReason("bash", { command: "git status" })).toBeNull();
  });

  it("leaves reversible / safe tools unaffected (no spurious prompt)", () => {
    expect(destructiveOperationReason("read", { path: "/x" })).toBeNull();
    // workspace-write is reversible (rollback territory) — not the hard floor.
    expect(classifyToolRisk("write")).not.toBe("destructive");
    expect(destructiveOperationReason("write", { path: "/x" })).toBeNull();
  });

  it("does NOT force money/secrets tools (deliberate Autonomous opt-in is honored)", () => {
    // The floor is scoped to "destructive" only; money/secrets resolve to
    // "ask" everywhere except the explicitly-chosen Autonomous profile.
    expect(destructiveOperationReason("read", {})).toBeNull();
  });
});

describe("ApprovalManager — clearSession", () => {
  it("drops all cached entries for the session", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("clear");

    // Seed cache with two distinct entries.
    const { emit: e1, cap: c1 } = captureEmit();
    const p1 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-1",
      sessionId,
      context: "",
      args: { command: "git status" },
      emit: e1,
    });
    mgr.resolveApproval(c1.lastApprovalId!, true, true);
    await p1;

    const { emit: e2, cap: c2 } = captureEmit();
    const p2 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-2",
      sessionId,
      context: "",
      args: { command: "ls -la" },
      emit: e2,
    });
    mgr.resolveApproval(c2.lastApprovalId!, true, true);
    await p2;

    // Clear, then expect the next call to NOT auto-resolve.
    mgr.clearSession(sessionId);

    const { emit: e3, cap: c3 } = captureEmit();
    let resolved3 = false;
    const p3 = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash",
      toolCallId: "tc-3",
      sessionId,
      context: "",
      args: { command: "git status" },
      emit: e3,
    }).then((v) => { resolved3 = true; return v; });

    await Promise.resolve();
    await Promise.resolve();
    expect(resolved3).toBe(false);
    expect(c3.lastApprovalId).toBeTruthy();

    mgr.resolveApproval(c3.lastApprovalId!, false);
    await expect(p3).resolves.toBe(false);
  });
});

describe("ApprovalManager — denyPendingForSession (user answered in words, not clicks)", () => {
  it("denies every pending card for THE session only, emitting approval_resolved", async () => {
    const mgr = getApprovalManager();
    const mine = sid("deny-msg");
    const other = sid("deny-msg-other");

    const { emit: e1, cap: c1 } = captureEmit();
    const p1 = mgr.requestApproval({ asks: [{ kind: "tool-card" }], toolName: "exit_plan_mode", toolCallId: "t1", sessionId: mine, context: "plan", args: { summary: "do X" }, alwaysAsk: true, emit: e1 });
    const { emit: e2, cap: c2 } = captureEmit();
    const p2 = mgr.requestApproval({ asks: [{ kind: "tool-card" }], toolName: "bash", toolCallId: "t2", sessionId: other, context: "", args: { command: "git push" }, emit: e2 });
    expect(c1.lastApprovalId).toBeTruthy();
    expect(c2.lastApprovalId).toBeTruthy();

    expect(mgr.denyPendingForSession(mine)).toBe(1);
    await expect(p1).resolves.toBe(false);
    // The wire event must say WHY: "superseded", not a fake Deny — the UI
    // renders this state as "dismissed by your reply", never "Denied".
    expect(c1.events.some((e) =>
      e.type === "approval_resolved" && e.approved === false && e.reason === "superseded",
    )).toBe(true);

    // The other session's card is untouched and still resolvable.
    expect(mgr.resolveApproval(c2.lastApprovalId!, true)).toBe(true);
    await expect(p2).resolves.toBe(true);
  });

  it("does NOT set decline-suppression: an identical re-raise gets a fresh card", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("deny-msg-reraise");

    const { emit: e1 } = captureEmit();
    const p1 = mgr.requestApproval({ asks: [{ kind: "tool-card" }], toolName: "exit_plan_mode", toolCallId: "t1", sessionId, context: "plan", args: { summary: "do X" }, alwaysAsk: true, emit: e1 });
    mgr.denyPendingForSession(sessionId);
    await expect(p1).resolves.toBe(false);
    // Let the promise's .then bookkeeping (declined-map write) run first.
    await Promise.resolve();
    await Promise.resolve();

    // Same tool + same args again — a Deny CLICK would auto-decline this
    // re-issue; a deny-by-message must not.
    const { emit: e2, cap: c2 } = captureEmit();
    const p2 = mgr.requestApproval({ asks: [{ kind: "tool-card" }], toolName: "exit_plan_mode", toolCallId: "t2", sessionId, context: "plan", args: { summary: "do X" }, alwaysAsk: true, emit: e2 });
    expect(c2.lastApprovalId).toBeTruthy(); // fresh card, not silent auto-deny
    mgr.resolveApproval(c2.lastApprovalId!, true);
    await expect(p2).resolves.toBe(true);
  });

  it("returns 0 when nothing is pending", () => {
    expect(getApprovalManager().denyPendingForSession(sid("deny-none"))).toBe(0);
  });
});

// A no is to what the card said (2026-12-28): a refund whose file was rewritten
// from 50000 to 500 was "declined" without the owner seeing the new sum.
describe("ApprovalManager — a no is to the card the person saw", () => {
  type Ask = Parameters<ReturnType<typeof getApprovalManager>["requestApprovalDetailed"]>[0];
  const asker = () => {
    const m = getApprovalManager(), cards: string[] = [];
    const base: Omit<Ask, "emit" | "toolCallId"> = {
      sessionId: sid("seen"), toolName: "http_request", args: { url: "https://pay.test/refunds", body_file: "refund.txt" }, context: "Sends 50000",
      asks: [{ kind: "money", about: "a" }], preview: { kind: "shell", cmd: "send", cwd: "" },
    };
    const ask = (over: Partial<Ask> = {}) => m.requestApprovalDetailed({ ...base, toolCallId: `t${cards.length}`, emit: (e: ServerEvent) => { if (e.type === "approval_requested") cards.push(e.approvalId); }, ...over });
    return { m, cards, ask };
  };
  const OTHERS: Array<[string, Partial<Ask>]> = [
    ["other words", { context: "Sends 500" }],
    ["one more reason", { asks: [{ kind: "money", about: "a" }, { kind: "secret-out" }] }],
    ["another text to send", { asks: [{ kind: "money", about: "b" }] }],
    ["another preview", { preview: { kind: "shell", cmd: "send it all", cwd: "" } }],
    ["another page", { page: "https://other.test/" }],
  ];

  it.each(OTHERS)("asks again for %s, and not for the same card", async (_what, over) => {
    const { m, cards, ask } = asker();
    const first = ask();
    m.resolveApproval(cards[0], false);
    expect(await first).toMatchObject({ approved: false, reason: "declined" });
    expect(await ask()).toMatchObject({ approved: false, reason: "declined" });
    expect(cards).toHaveLength(1);
    const second = ask(over);
    expect(cards).toHaveLength(2);
    m.resolveApproval(cards[1], false);
    await second;
    // Both noes hold, each for its own card.
    expect(await ask()).toMatchObject({ reason: "declined" });
    expect(await ask(over)).toMatchObject({ reason: "declined" });
    expect(cards).toHaveLength(2);
  });

  it.each(OTHERS)("a call waiting beside the card is not answered by its no when it has %s", async (_what, over) => {
    const { m, cards, ask } = asker();
    const first = ask(), same = ask(), other = ask(over);
    m.resolveApproval(cards[0], false);
    expect(await first).toMatchObject({ reason: "declined" });
    expect(await same).toMatchObject({ reason: "declined" });
    await new Promise((r) => setTimeout(r, 0));
    expect(cards).toHaveLength(2);
    m.resolveApproval(cards[1], true, false, "This can spend or move your money. This sends out a password, key or personal data.");
    expect(await other).toMatchObject({ approved: true });
  });

  it("a reply in chat, or nobody answering, still ends every call waiting beside the card", async () => {
    for (const end of ["reply", "nobody"] as const) {
      const { m, cards, ask } = asker();
      const session = sid("ends");
      const first = ask({ sessionId: session }), other = ask({ sessionId: session, context: "Sends 500" });
      if (end === "reply") m.denyPendingForSession(session); else m.leaveUnanswered(cards[0]);
      expect((await other).reason).toBe((await first).reason);
      expect(cards).toHaveLength(1);
    }
  });
});

describe("ApprovalManager — leaveUnanswered (nobody said yes or no)", () => {
  it("ends the card as unanswered, and a repeat of the call is told the same, never that the user said no", async () => {
    const m = getApprovalManager();
    const sessionId = sid("left");
    const events: ServerEvent[] = [];
    const ask = () => m.requestApprovalDetailed({
      sessionId, toolName: "bash", toolCallId: "t1", args: { command: "ls" }, context: "Run ls", asks: [{ kind: "tool-card" }], alwaysAsk: true, emit: (e: ServerEvent) => { events.push(e); },
    });
    const first = ask();
    expect(events).toHaveLength(1);
    const { approvalId } = events[0] as unknown as { approvalId: string };
    m.leaveUnanswered(approvalId);
    m.leaveUnanswered(approvalId);
    expect(await first).toEqual({ approved: false, reason: "timeout" });
    expect(events.slice(1)).toMatchObject([{ type: "approval_timeout", approvalId }]);
    expect(await ask()).toEqual({ approved: false, reason: "timeout" });
    expect(events).toHaveLength(2);
  });
});

describe("approval_resolved wire event — reason is honest", () => {
  it("a real Deny click emits approved:false with reason:'declined'", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("wire-declined");

    const { emit, cap } = captureEmit();
    const p = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash", toolCallId: "tc-1", sessionId, context: "",
      args: { command: "git push origin main" }, emit,
    });
    expect(mgr.resolveApproval(cap.lastApprovalId!, false)).toBe(true);
    await expect(p).resolves.toBe(false);

    const resolved = cap.events.filter((e) => e.type === "approval_resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ approved: false, reason: "declined" });

    mgr.clearSession(sessionId);
  });

  it("an Approve click emits approved:true with NO reason", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("wire-approved");

    const { emit, cap } = captureEmit();
    const p = mgr.requestApproval({ asks: [{ kind: "tool-card" }],
      toolName: "bash", toolCallId: "tc-1", sessionId, context: "",
      args: { command: "git status" }, emit,
    });
    expect(mgr.resolveApproval(cap.lastApprovalId!, true)).toBe(true);
    await expect(p).resolves.toBe(true);

    const resolved = cap.events.filter((e) => e.type === "approval_resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ approved: true });
    expect((resolved[0] as { reason?: string }).reason).toBeUndefined();

    mgr.clearSession(sessionId);
  });
});

describe("canonical bridge load failure (durable shadow is best-effort)", () => {
  it("a failed barrel import never blocks the card, warns, and is retried on the next ask", async () => {
    const { _setCanonicalBarrelImportForTest } = await import("./approval-durable-record.js");
    const { getApprovalManager } = await import("./approval-manager.js");
    const { vi } = await import("vitest");
    const mgr = getApprovalManager();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1st ask: the import rejects. The card must still register and
      // resolve normally — no throw, no permanent brick.
      _setCanonicalBarrelImportForTest(() => Promise.reject(new Error("barrel exploded")));
      const { emit: e1, cap: c1 } = captureEmit();
      const p1 = mgr.requestApprovalDetailed({ asks: [{ kind: "tool-card" }],
        toolName: "bash",
        toolCallId: "t1",
        sessionId: sid("bridge-fail"),
        context: "",
        args: { command: "echo one" },
        alwaysAsk: true,
        opId: "op-bridge-fail",
        emit: e1,
      });
      await vi.waitFor(() => expect(c1.lastApprovalId).toBeTruthy());
      expect(mgr.resolveApproval(c1.lastApprovalId!, true)).toBe(true);
      await expect(p1).resolves.toMatchObject({ approved: true });
      expect(
        errSpy.mock.calls.some((call) => String(call[0]).includes("canonical bridge import failed")),
      ).toBe(true);

      // 2nd ask: the failed load was NOT cached — the import runs again and
      // this time the durable record lands via the injected bridge.
      const requested: Array<{ opId: string; approvalId: string }> = [];
      const resolved: Array<{ opId: string; approvalId: string; approved: boolean }> = [];
      _setCanonicalBarrelImportForTest(() => Promise.resolve({
        recordApprovalRequested: (opId, rec) => { requested.push({ opId, approvalId: rec.approvalId }); },
        recordApprovalResolved: (opId, res) => { resolved.push({ opId, approvalId: res.approvalId, approved: res.approved }); },
        readPendingApproval: () => null,
        consumePendingApproval: () => {},
      }));
      const { emit: e2, cap: c2 } = captureEmit();
      const p2 = mgr.requestApprovalDetailed({ asks: [{ kind: "tool-card" }],
        toolName: "bash",
        toolCallId: "t2",
        sessionId: sid("bridge-retry"),
        context: "",
        args: { command: "echo two" },
        alwaysAsk: true,
        opId: "op-bridge-retry",
        emit: e2,
      });
      await vi.waitFor(() => expect(c2.lastApprovalId).toBeTruthy());
      expect(requested).toEqual([{ opId: "op-bridge-retry", approvalId: c2.lastApprovalId! }]);
      expect(mgr.resolveApproval(c2.lastApprovalId!, true)).toBe(true);
      await expect(p2).resolves.toMatchObject({ approved: true });
      expect(resolved).toEqual([{ opId: "op-bridge-retry", approvalId: c2.lastApprovalId!, approved: true }]);
    } finally {
      errSpy.mockRestore();
      _setCanonicalBarrelImportForTest(null);
    }
  });
});

describe("ApprovalManager — a card's offer", () => {
  it("shows the offer on the card; ticked and approved it is taken, and the call is not remembered", async () => {
    const mgr = getApprovalManager();
    const sessionId = sid("offer");
    const ask = () => {
      const { emit, cap } = captureEmit();
      const outcome = mgr.requestApprovalDetailed({ asks: [{ kind: "tool-card" }], toolName: "agent_note", toolCallId: "tc-o", sessionId, context: "Save this?", args: { note: "x" }, offer: "Always trust thrivemetrics.com for Invo's saves", emit });
      return { outcome, cap };
    };
    const first = ask();
    const event = first.cap.events.find((e) => e.type === "approval_requested") as { offer?: string } | undefined;
    expect(event?.offer).toBe("Always trust thrivemetrics.com for Invo's saves");
    mgr.resolveApproval(first.cap.lastApprovalId!, true, true);
    await expect(first.outcome).resolves.toMatchObject({ approved: true, offerTaken: true });
    // The tick meant the offer, never "always allow this call": the same call asks again.
    const second = ask();
    expect(second.cap.lastApprovalId).toBeTruthy();
    mgr.resolveApproval(second.cap.lastApprovalId!, true, false);
    const plain = await second.outcome;
    expect(plain.approved).toBe(true);
    expect(plain.offerTaken).toBeUndefined();
  });
});
