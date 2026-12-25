import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opDir } from "../ops/event-log.js";
import { setAriRequired } from "../ari-kernel/state.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { hasAmbiguousSideEffects } from "./side-effect-journal.js";

const opIds: string[] = [];
let seq = 0;

function opId(label: string): string {
  const id = `op_journal_${label}_${process.pid}_${seq++}`;
  opIds.push(id);
  return id;
}

function mutationTool(execute: ToolDefinition["execute"]): ToolDefinition {
  return {
    name: "journal_mutation",
    description: "journal regression probe",
    parameters: { type: "object" },
    effect: { class: "non-idempotent" },
    execute,
  };
}

async function dispatch(
  operationId: string,
  tool: ToolDefinition,
  args: Record<string, unknown>,
  sessionId: string,
): Promise<ToolResult> {
  return dispatchOne(
    { id: "stable-call", name: tool.name, args },
    {
      toolMap: new Map([[tool.name, tool]]),
      security: undefined as never,
      sessionId,
      operationId,
      callContext: "local",
    },
  );
}

function journalFile(operationId: string): string {
  const dir = join(opDir(operationId), "side-effects");
  const files = readdirSync(dir).filter(file => file.endsWith(".json"));
  expect(files).toHaveLength(1);
  return join(dir, files[0]);
}

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));
afterEach(() => {
  while (opIds.length > 0) rmSync(opDir(opIds.pop()!), { recursive: true, force: true });
});

// Windows reuses pids quickly: a crashed run's pid held by an unrelated process
// left its call "claimed by a live execution" forever (the
// side-effect-crash-resume flake under full-suite load, 2026-11-15). A claim
// names its owner's start time too, so a reused pid is not the owner.
describe("a claim belongs to the process that made it, not to its pid", () => {
  async function claimLeftByACrash(label: string): Promise<{ operationId: string; tool: ToolDefinition; runs: () => number }> {
    const { _setSideEffectJournalHookForTests } = await import("./side-effect-journal.js");
    const operationId = opId(label);
    let executions = 0;
    const tool = mutationTool(async () => { executions++; return { content: "effect" }; });
    _setSideEffectJournalHookForTests((phase) => { if (phase === "prepared") throw new Error("runtime died after prepare"); });
    // The run "dies" right after its claim is written: the hook's throw stands
    // in for the process ending there, leaving the claim behind.
    try { await dispatch(operationId, tool, { transfer: label }, `${label}-first`); }
    catch { /* the simulated death */ }
    finally { _setSideEffectJournalHookForTests(undefined); }
    expect(executions).toBe(0);
    return { operationId, tool, runs: () => executions };
  }

  it("runs the call when the claim's pid now belongs to a different process", async () => {
    const { operationId, tool, runs } = await claimLeftByACrash("reused-pid");
    const path = journalFile(operationId);
    const entry = JSON.parse(readFileSync(path, "utf-8")) as { claim: { pid: number; incarnation: string } };
    // This test process stands in for the unrelated one that got the pid.
    entry.claim.incarnation = `${entry.claim.pid}:a-process-started-earlier`;
    writeFileSync(path, JSON.stringify(entry, null, 2));

    const resumed = await dispatch(operationId, tool, { transfer: "reused-pid" }, "reused-pid-second");
    expect(resumed.isError).toBeFalsy();
    expect(runs()).toBe(1);
  });

  it("still blocks while the process that made the claim is running", async () => {
    const { operationId, tool, runs } = await claimLeftByACrash("live-owner");
    const blocked = await dispatch(operationId, tool, { transfer: "live-owner" }, "live-owner-second");
    expect(blocked.content).toContain("claimed by a live execution");
    expect(runs()).toBe(0);
  });

  it("judges a claim written before start times were recorded by its pid, as before", async () => {
    const { operationId, tool, runs } = await claimLeftByACrash("old-claim");
    const path = journalFile(operationId);
    const entry = JSON.parse(readFileSync(path, "utf-8")) as { claim: Record<string, unknown> };
    delete entry.claim.incarnation;
    writeFileSync(path, JSON.stringify(entry, null, 2));
    const blocked = await dispatch(operationId, tool, { transfer: "old-claim" }, "old-claim-second");
    expect(blocked.content).toContain("claimed by a live execution");
    expect(runs()).toBe(0);
  });

  function damageClaim(operationId: string, pid: number, state: "prepared" | "executing"): void {
    const path = journalFile(operationId);
    const entry = JSON.parse(readFileSync(path, "utf-8")) as { state: string; claim: { pid: number } };
    entry.claim.pid = pid;
    entry.state = state;
    writeFileSync(path, JSON.stringify(entry, null, 2));
  }

  it.each([0, -5, 1.5])("refuses a claim whose pid is %s as a damaged journal, and runs nothing", async (pid) => {
    const { operationId, tool, runs } = await claimLeftByACrash("not-a-pid");
    damageClaim(operationId, pid, "prepared");
    const refused = await dispatch(operationId, tool, { transfer: "not-a-pid" }, "not-a-pid-second");
    expect(refused.content).toContain("journal_integrity_failure");
    expect(runs()).toBe(0);
  });

  // No process can have this pid, so its claim is not held; what the entry says
  // had already happened decides whether the call may run.
  it("runs a call that never began when its claim names an impossible pid", async () => {
    const { operationId, tool, runs } = await claimLeftByACrash("impossible-prepared");
    damageClaim(operationId, 2 ** 53, "prepared");
    const resumed = await dispatch(operationId, tool, { transfer: "impossible-prepared" }, "impossible-prepared-second");
    expect(resumed.isError).toBeFalsy();
    expect(runs()).toBe(1);
  });

  it("never repeats a non-idempotent call that had begun when its claim names an impossible pid", async () => {
    const { operationId, tool, runs } = await claimLeftByACrash("impossible-executing");
    damageClaim(operationId, 2 ** 53, "executing");
    for (const attempt of ["second", "third"]) {
      const refused = await dispatch(operationId, tool, { transfer: "impossible-executing" }, `impossible-executing-${attempt}`);
      expect(refused.content).toContain("outcome is ambiguous");
    }
    expect(runs()).toBe(0);
  });
});

describe("an ambiguous outcome says why it is unknown", () => {
  it("names the tool's own error, not a stopped runtime, when the tool threw", async () => {
    const operationId = opId("threw");
    const tool = mutationTool(async () => { throw new Error("EPERM: operation not permitted, rename 'page.md.tmp' -> 'page.md'"); });

    const first = await dispatch(operationId, tool, { value: 1 }, "threw-first");
    expect(first.status).toBe("blocked");
    expect(first.content).toContain("the tool failed partway: EPERM: operation not permitted");
    expect(first.content).not.toContain("runtime stopped");

    // The same call again is still refused, with the same reason.
    const again = await dispatch(operationId, tool, { value: 1 }, "threw-again");
    expect(again.content).toContain("the tool failed partway: EPERM");
  });
});

describe("side-effect journal integrity and claims", () => {
  it("atomically claims a concurrent identical call so the effect executes once", async () => {
    const operationId = opId("concurrent");
    let executions = 0;
    let announceStarted!: () => void;
    let releaseEffect!: () => void;
    const started = new Promise<void>(resolve => { announceStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseEffect = resolve; });
    const tool = mutationTool(async () => {
      executions++;
      announceStarted();
      await release;
      return { content: "effect-complete" };
    });

    const first = dispatch(operationId, tool, { value: 1 }, "claim-first");
    await started;
    const duplicate = await dispatch(operationId, tool, { value: 1 }, "claim-second");
    releaseEffect();
    const original = await first;

    expect(executions).toBe(1);
    expect(original.content).toContain("effect-complete");
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toContain("execution_in_progress");
  });

  it("binds one call identity to one fingerprint and blocks changed args", async () => {
    const operationId = opId("fingerprint");
    let executions = 0;
    const tool = mutationTool(async args => {
      executions++;
      return { content: `effect:${String(args.value)}` };
    });

    await dispatch(operationId, tool, { value: "original" }, "fingerprint-first");
    const mismatch = await dispatch(operationId, tool, { value: "changed" }, "fingerprint-second");

    expect(executions).toBe(1);
    expect(mismatch.isError).toBe(true);
    expect(mismatch.content).toContain("journal_integrity_failure");
    expect(readdirSync(join(opDir(operationId), "side-effects")).filter(file => file.endsWith(".json"))).toHaveLength(1);
  });

  it.each([
    ["completed result missing", (entry: Record<string, unknown>) => { delete entry.result; }],
    ["unknown state", (entry: Record<string, unknown>) => { entry.state = "corrupt-state"; }],
    ["identity mismatch", (entry: Record<string, unknown>) => { entry.operationId = "different-op"; }],
    ["invalid result shape", (entry: Record<string, unknown>) => { entry.result = { content: 42 }; }],
  ])("fails closed on valid-JSON corruption: %s", async (label, corrupt) => {
    const operationId = opId(`corrupt-${label.replaceAll(" ", "-")}`);
    let executions = 0;
    const tool = mutationTool(async () => {
      executions++;
      return { content: "non-idempotent-effect" };
    });
    const args = { transfer: "fixed" };
    await dispatch(operationId, tool, args, `corrupt-first-${label}`);
    const path = journalFile(operationId);
    const entry = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    corrupt(entry);
    writeFileSync(path, JSON.stringify(entry, null, 2));

    const blocked = await dispatch(operationId, tool, args, `corrupt-second-${label}`);

    expect(executions).toBe(1);
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain("journal_integrity_failure");
  });

  it("fails closed on malformed JSON without repeating a non-idempotent effect", async () => {
    const operationId = opId("malformed-json");
    let executions = 0;
    const tool = mutationTool(async () => {
      executions++;
      return { content: "non-idempotent-effect" };
    });
    const args = { transfer: "fixed" };
    await dispatch(operationId, tool, args, "malformed-first");
    writeFileSync(journalFile(operationId), "{not-json");

    const blocked = await dispatch(operationId, tool, args, "malformed-second");

    expect(executions).toBe(1);
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain("journal_integrity_failure");
  });

  it("blocks provider crossing for ambiguous or corrupt durable effects", async () => {
    const operationId = opId("failover-ambiguous");
    await dispatch(operationId, mutationTool(async () => ({ content: "done" })), {}, "first");
    const path = journalFile(operationId);
    const entry = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    entry.state = "ambiguous";
    delete entry.result;
    entry.reconciliationReason = "test crash after remote mutation";
    writeFileSync(path, JSON.stringify(entry));
    expect(hasAmbiguousSideEffects(operationId)).toBe(true);
    writeFileSync(path, "{broken");
    expect(hasAmbiguousSideEffects(operationId)).toBe(true);
  });
});
