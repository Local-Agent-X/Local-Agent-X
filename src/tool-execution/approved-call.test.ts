// The user's Approve on a parked call runs that exact call once, through the
// whole pipeline: the gates that parked it take the user's one-shot yes, and
// every other gate judges it again, as the run that made it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchApprovedCall } from "./approved-call.js";
import { executeToolCalls } from "./execute-tool.js";
import { getApprovalManager } from "../approval-manager.js";
import { inboxStore } from "../inbox/index.js";
import { clearSessionProfile, getSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import type { DeferredCallRecord } from "../inbox/types.js";
import { clearSessionWorkRoot, resolveAgentPath, sessionWorkRootOf, setSessionWorkRoot } from "../workspace/paths.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import type { ThreatEngine } from "../threat/threat-engine.js";
import type { RBACManager } from "../rbac.js";

const SESSION = "cron-nightly-1700000000000";
let dir: string;
let shellRuns: string[];
const prevDataDir = process.env.LAX_DATA_DIR;

const bash = {
  name: "bash", description: "stub", parameters: { type: "object", properties: {} },
  execute: async (args: Record<string, unknown>) => { shellRuns.push(String(args.command)); return { content: `ran ${String(args.command)}` }; },
} as unknown as ToolDefinition;

const call = (over: Partial<DeferredCallRecord> = {}): DeferredCallRecord => ({
  toolName: "bash", args: { command: "echo hi" }, callContext: "cron", reason: "BLOCKED (unattended)", jobLabel: "Scheduled job",
  asks: [{ kind: "profile", risk: "shell" }, { kind: "unattended-shell" }],
  sessionId: SESSION, cronJobId: "nightly", ...over,
});

const fakeThreat = () => ({
  evaluateToolResult: vi.fn(() => ({ blocked: false })),
  isRestricted: () => false,
  getRestrictionEvidence: () => [],
}) as unknown as ThreatEngine & { evaluateToolResult: ReturnType<typeof vi.fn> };

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-approved-call-"));
  process.env.LAX_DATA_DIR = dir;
  shellRuns = [];
  // Safe asks before any shell call, so the run parks it at the approval
  // phase, and on an unconfined host the unattended shell gate would refuse
  // it again after that.
  setSessionProfile(SESSION, "Safe");
});
afterEach(() => {
  clearSessionProfile(SESSION);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

function deps(over: Record<string, unknown> = {}) {
  return { tools: [bash], security: undefined as never, ...over };
}

describe("dispatchApprovedCall", () => {
  it("runs the exact call once: the approval phase takes the yes without a card, the shell gate honours it, the threat engine sees it as the user's", async () => {
    const events: ServerEvent[] = [];
    const threatEngine = fakeThreat();
    const out = await dispatchApprovedCall(call(), "inb_1", "", deps({ threatEngine, onEvent: (e: ServerEvent) => events.push(e) }));
    expect(out.status).toBe("ok");
    expect(out.text).toContain("ran echo hi");
    expect(shellRuns).toEqual(["echo hi"]);
    expect(events.some((e) => e.type === "approval_requested")).toBe(false);
    expect(getApprovalManager().pendingCount()).toBe(0);
    expect(threatEngine.evaluateToolResult).toHaveBeenCalledTimes(1);
    expect(threatEngine.evaluateToolResult.mock.calls[0][4]).toMatchObject({ approvedByUser: true });
    expect(inboxStore().list()).toHaveLength(0);
  });

  it("leaves no grant behind, so the same call dispatched again unattended is parked, not run", async () => {
    await dispatchApprovedCall(call(), "inb_1", "", deps());
    expect(getApprovalManager().callGrants.size()).toBe(0);
    const msgs = await executeToolCalls(
      [{ id: "again", name: "bash", arguments: JSON.stringify({ command: "echo hi" }) }],
      new Map([["bash", bash]]), undefined as never, undefined, undefined, undefined, undefined, SESSION,
      undefined, undefined, undefined, undefined, undefined, "cron",
    );
    expect(shellRuns).toEqual(["echo hi"]);
    expect(String(msgs[0]?.content)).toMatch(/^\[blocked, /);
    expect(inboxStore().list().map((i) => i.kind)).toEqual(["approval"]);
  });

  it("a grant no gate needed is revoked when the dispatch returns", async () => {
    clearSessionProfile(SESSION);
    setSessionProfile(SESSION, "Autonomous");
    const local = call({ callContext: "delegated", sessionId: "delegated-wt-1", cronJobId: undefined });
    const taskList = { name: "task_list", description: "stub", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "none" }) } as unknown as ToolDefinition;
    const out = await dispatchApprovedCall({ ...local, toolName: "task_list", args: {} }, "inb_2", "", deps({ tools: [taskList] }));
    expect(out.status).toBe("ok");
    expect(getApprovalManager().callGrants.size()).toBe(0);
  });

  it("leaves no grant when it can't be set up to run", async () => {
    await expect(dispatchApprovedCall(call(), "inb_1", "", deps({ jobProfile: () => { throw new Error("the jobs file is locked"); } }))).rejects.toThrow("locked");
    expect(getApprovalManager().callGrants.size()).toBe(0);
    expect(shellRuns).toEqual([]);
  });

  it("two approvals of one run each keep its profile and folder until they are done", async () => {
    clearSessionProfile(SESSION);
    const ends: Array<() => void> = [];
    const seen: Array<{ profile?: string; root?: string }> = [];
    const look = () => seen.push({ profile: getSessionProfile(SESSION), root: sessionWorkRootOf(SESSION) });
    const slow = { name: "task_list", description: "stub", parameters: { type: "object", properties: {} }, execute: async () => {
      look();
      await new Promise<void>((resolve) => ends.push(resolve));
      look();
      return { content: "none" };
    } } as unknown as ToolDefinition;
    const one = (n: number) => dispatchApprovedCall(call({ toolName: "task_list", args: { n }, workRoot: dir, pin: { profile: "Normal", jobId: "nightly" } }), `inb_${n}`, "", deps({ tools: [slow] }));
    const [first, second] = [one(1), one(2)];
    await vi.waitFor(() => expect(ends).toHaveLength(2));
    ends[0]();
    await first;
    ends[1]();
    await second;
    expect(seen).toHaveLength(4);
    expect(new Set(seen.map((s) => s.profile))).toEqual(new Set(["Normal"]));
    expect(new Set(seen.map((s) => s.root)).size).toBe(1);
    expect(seen[0].root).toBeTruthy();
    // Nothing of theirs stays on the session.
    expect(getSessionProfile(SESSION)).toBeUndefined();
    expect(sessionWorkRootOf(SESSION)).toBeUndefined();
  });

  it("every other gate still judges it: a kill switch turned off since the run blocks it, and nothing runs", async () => {
    const before = getRuntimeConfig();
    setRuntimeConfig({ ...before, enableShell: false });
    try {
      const out = await dispatchApprovedCall(call(), "inb_3", "", deps());
      expect(out.status).toBe("blocked");
      expect(out.text).toMatch(/Shell Access is disabled/);
    } finally { setRuntimeConfig(before); }
    expect(shellRuns).toEqual([]);
    expect(getApprovalManager().callGrants.size()).toBe(0);
  });

  it("RBAC judges it as the role the run dispatched with, never the approver's", async () => {
    const checkTool = vi.fn((role: string) => role === "agent"
      ? { allowed: false, role, reason: "agents may not use bash" }
      : { allowed: true, role, reason: "ok" });
    const rbac = { checkTool } as unknown as RBACManager;
    const out = await dispatchApprovedCall(call({ callerRole: "agent" }), "inb_4", "", deps({ rbac }));
    expect(checkTool).toHaveBeenCalledWith("agent", "bash");
    expect(checkTool).not.toHaveBeenCalledWith("operator", expect.anything());
    expect(out.status).toBe("blocked");
    expect(shellRuns).toEqual([]);
  });

  it("runs where the run worked: the run's folder anchors its relative paths during the call, and is gone again after", async () => {
    const root = mkdtempSync(join(tmpdir(), "lax-approved-root-"));
    const seen: Array<{ root?: string; path: string }> = [];
    const write = {
      name: "write", description: "stub", parameters: { type: "object", properties: {} },
      execute: async (args: Record<string, unknown>) => {
        seen.push({ root: sessionWorkRootOf(SESSION), path: resolveAgentPath(String(args.path), SESSION) });
        return { content: "wrote" };
      },
    } as unknown as ToolDefinition;
    // The run that parked it has ended: its root is no longer registered.
    clearSessionWorkRoot(SESSION);
    await dispatchApprovedCall(call({ toolName: "write", args: { path: "../experiments/notes.md", content: "x" }, asks: [{ kind: "profile", risk: "workspace-write" }], workRoot: root }), "inb_root", "", deps({ tools: [bash, write] }));
    expect(seen).toHaveLength(1);
    expect(seen[0].path).toBe(join(root, "..", "experiments", "notes.md"));
    expect(sessionWorkRootOf(SESSION)).toBeUndefined();
    // A root the session holds again by then is left as it is.
    setSessionWorkRoot(SESSION, dir);
    const held = sessionWorkRootOf(SESSION);
    await dispatchApprovedCall(call({ toolName: "write", args: { path: "a.md", content: "x" }, workRoot: root }), "inb_root2", "", deps({ tools: [bash, write] }));
    expect(sessionWorkRootOf(SESSION)).toBe(held);
    clearSessionWorkRoot(SESSION);
    rmSync(root, { recursive: true, force: true });
  });
});
