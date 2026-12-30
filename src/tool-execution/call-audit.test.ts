// Every call the dispatcher takes leaves exactly one record on the signed
// trail, whichever way it ends and whether or not its run has a threat engine.
// The record used to be the threat engine's, so a spawned or scheduled agent's
// calls, and any call a gate ended, were on nobody's record.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../types.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { CryptoAuditTrail } from "../threat/audit-trail.js";
import { listAuditFiles, parseAuditLines, type ThreatAuditEntry } from "../threat/audit-crypto.js";
import { registerRedactedSecretValue, unregisterRedactedSecretValue } from "../security/secrets/index.js";
import { argsForRecord } from "./call-audit.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { executeToolCalls } from "./execute-tool.js";
import { withStubTools } from "./stub-tool-policy.test-helper.js";
import { markDryRunSession } from "./resolve-tool.js";

// The kernel refuses a name no table classifies, as these stubs are.
vi.mock("../ari-kernel/index.js", async (original) => ({
  ...(await original<typeof import("../ari-kernel/index.js")>()),
  ariEvaluate: vi.fn(async () => ({ allowed: true, reason: "stubbed" })),
}));

let dir: string;
const before = { dir: process.env.LAX_DATA_DIR, key: process.env.LAX_AUDIT_KEY };
const restore = (name: string, value: string | undefined): void => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-call-audit-"));
  process.env.LAX_DATA_DIR = dir;
  process.env.LAX_AUDIT_KEY = "test-call-audit-key-0123456789abcdef";
});
afterEach(() => {
  restore("LAX_DATA_DIR", before.dir);
  restore("LAX_AUDIT_KEY", before.key);
  rmSync(dir, { recursive: true, force: true });
});

const stub = (name: string, execute: ToolDefinition["execute"]): ToolDefinition =>
  ({ name, description: name, parameters: { type: "object", properties: {} }, execute }) as ToolDefinition;

const calls = (): ThreatAuditEntry[] =>
  listAuditFiles(join(dir, "audit")).flatMap((f) => parseAuditLines(readFileSync(f.path, "utf-8"))).filter((e) => e.event.startsWith("tool_"));

let n = 0;
async function call(tool: ToolDefinition, args: Record<string, unknown> = {}, more: Partial<Parameters<typeof dispatchOne>[1]> = {}) {
  return dispatchOne({ id: `c${++n}`, name: tool.name, args }, {
    toolMap: new Map([[tool.name, tool]]), security: undefined as never, sessionId: `call-audit-${n}`, ...more,
  });
}

describe("one record per call", () => {
  it("a run with no threat engine: the call, its session and its arguments", async () => {
    await call(stub("probe_ok", async () => ({ content: "done" })), { target: "notes.md" }, { sessionId: "agent-1", callContext: "delegated" });
    const [entry, ...rest] = calls();
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ event: "tool_executed", decision: "allow", toolName: "probe_ok", sessionId: "agent-1" });
    expect(entry.reason).toContain('"target":"notes.md"');
  });

  it("a run with a threat engine: still one, with what the engine read", async () => {
    await call(stub("probe_ok", async () => ({ content: "done" })), {}, { threatEngine: new ThreatEngine(dir, "chat-1") });
    const [entry, ...rest] = calls();
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ event: "tool_executed", threatScore: 0 });
  });

  it("a call a gate ends before it runs is recorded as blocked, naming the gate", async () => {
    const execute = vi.fn(async () => ({ content: "x" }));
    const tool = stub("nobody_registered_this", execute);
    await call(tool, {}, { toolPolicy: withStubTools([]) });
    expect(execute).not.toHaveBeenCalled();
    const [entry, ...rest] = calls();
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ event: "tool_blocked", decision: "block", toolName: "nobody_registered_this" });
    expect(entry.reason).toMatch(/^Blocked by \S+: /);
  });

  it("a tool that fails, and one that throws, are recorded as run", async () => {
    await call(stub("probe_fail", async () => ({ content: "no such row", isError: true })));
    await call(stub("probe_throw", async () => { throw new Error("boom"); }));
    expect(calls().map((e) => [e.toolName, e.event, /ended error/.test(e.reason)])).toEqual([
      ["probe_fail", "tool_executed", true], ["probe_throw", "tool_executed", true],
    ]);
  });

  it("a call answered without running says so", async () => {
    markDryRunSession("call-audit-dry");
    await call(stub("probe_ok", async () => ({ content: "done" })), { a: 1 }, { sessionId: "call-audit-dry" });
    expect(calls().map((e) => e.event)).toEqual(["tool_not_run"]);
  });

  it("a batch leaves one each, on a chain that verifies", async () => {
    const tool = { ...stub("probe_ok", async () => ({ content: "done" })), readOnly: true } as ToolDefinition;
    const batch = Array.from({ length: 12 }, (_, i) => ({ id: `b${i}`, name: tool.name, arguments: JSON.stringify({ i }) }));
    const toolMap = new Map([[tool.name, tool]]);
    await executeToolCalls(batch, toolMap, undefined as never, withStubTools(toolMap.keys()), undefined, undefined, undefined, "batch");
    expect(calls().map((e) => e.event)).toEqual(Array(12).fill("tool_executed"));
    const [file] = listAuditFiles(join(dir, "audit"));
    expect(CryptoAuditTrail.verify(file.path)).toMatchObject({ valid: true, total: 12 });
    expect(readdirSync(join(dir, "audit")).filter((f) => f.includes("lock"))).toEqual([]);
  });
});

describe("what a record holds of the arguments", () => {
  it("never a secret: by shape, by field name, or by being stored", () => {
    const stored = "plum-otter-harbor-7741";
    registerRedactedSecretValue(stored);
    try {
      const text = argsForRecord({
        headers: { "X-Key": "AKIAIOSFODNN7EXAMPLE" }, password: "hunter2hunter2", body: `note ${stored} end`,
        long: `${"x ".repeat(55)}AKIAIOSFODNN7EXAMPLE ${"y".repeat(50)}`,
      });
      expect(text).not.toContain("AKIAIO");
      expect(text).not.toContain("7EXAMPLE");
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain(stored);
    } finally { unregisterRedactedSecretValue(stored); }
  });

  it("long values are cut with their length, and the server's own stamps left out", () => {
    const text = argsForRecord({ content: "a".repeat(5_000), path: "a.md", _sessionId: "s" });
    expect(text.length).toBeLessThan(700);
    expect(text).toContain("(5000 chars)");
    expect(text).toContain('"path":"a.md"');
    expect(text).not.toContain("_sessionId");
  });
});
