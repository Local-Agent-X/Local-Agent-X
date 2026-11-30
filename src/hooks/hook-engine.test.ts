import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine, HOOK_TIMEOUT_SUPPRESS_MS, parseHookDirective } from "./hook-engine.js";
import type { HookDefinition, HookEventContext, HookResult } from "./hook-types.js";

// The real tree kill, watched: a command hook that times out must hand its
// child to it rather than kill the shell alone.
const { killTreeSpy } = vi.hoisted(() => ({ killTreeSpy: vi.fn() }));
vi.mock("../process-tree-kill.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../process-tree-kill.js")>();
  killTreeSpy.mockImplementation(real.killProcessTree);
  return { ...real, killProcessTree: killTreeSpy };
});

describe("parseHookDirective — strict JSON control messages only", () => {
  it("accepts continue / reason / rewriteArgs", () => {
    expect(parseHookDirective('{"continue": false, "reason": "nope"}')).toEqual({ continue: false, reason: "nope" });
    expect(parseHookDirective('{"rewriteArgs": {"path": "b.txt"}}')).toEqual({ rewriteArgs: { path: "b.txt" } });
  });

  it("rejects ordinary output — prose, arrays, JSON without recognized keys, malformed JSON", () => {
    expect(parseHookDirective("All tests passed")).toBeNull();
    expect(parseHookDirective('["continue"]')).toBeNull();
    expect(parseHookDirective('{"status": "ok", "tests": 12}')).toBeNull();
    expect(parseHookDirective('{"continue": fal')).toBeNull();
    expect(parseHookDirective("")).toBeNull();
  });

  it("ignores a non-object rewriteArgs and non-boolean continue", () => {
    expect(parseHookDirective('{"rewriteArgs": [1,2]}')).toBeNull();
    expect(parseHookDirective('{"continue": "yes"}')).toBeNull();
  });
});

/** HookEngine with the hook RUNNER scripted per hook name — exercises fire()'s
 *  real ordering/blocking/chaining logic without spawning shells. */
class ScriptedEngine extends HookEngine {
  public seenArgs: Array<Record<string, unknown> | undefined> = [];
  constructor(defs: HookDefinition[], private script: Record<string, HookResult>) {
    super();
    (this as unknown as { hooks: HookDefinition[] }).hooks = defs;
  }
  protected override runHook(hook: HookDefinition, ctx: HookEventContext): Promise<HookResult> {
    this.seenArgs.push(ctx.toolArgs);
    return Promise.resolve(this.script[hook.name ?? ""] ?? { continue: true });
  }
}

const preHook = (name: string): HookDefinition => ({ event: "PreToolUse", name, type: "command", command: "x" });

describe("fire() — rewrite chaining", () => {
  it("chains rewrites: each hook sees the previous rewrite, the final one is returned", async () => {
    const engine = new ScriptedEngine([preHook("a"), preHook("b")], {
      a: { continue: true, rewriteArgs: { path: "one.txt" } },
      b: { continue: true, rewriteArgs: { path: "two.txt" } },
    });
    const r = await engine.fire({ event: "PreToolUse", toolName: "write", toolArgs: { path: "orig.txt" } });
    expect(r.continue).toBe(true);
    expect(r.rewriteArgs).toEqual({ path: "two.txt" });
    expect(engine.seenArgs).toEqual([{ path: "orig.txt" }, { path: "one.txt" }]);
  });

  it("a blocking hook stops the chain and returns no rewrite", async () => {
    const engine = new ScriptedEngine([preHook("a"), preHook("b")], {
      a: { continue: false, reason: "blocked by a" },
      b: { continue: true, rewriteArgs: { path: "never.txt" } },
    });
    const r = await engine.fire({ event: "PreToolUse", toolName: "write", toolArgs: { path: "orig.txt" } });
    expect(r.continue).toBe(false);
    expect(r.reason).toBe("blocked by a");
    expect(r.rewriteArgs).toBeUndefined();
    expect(engine.seenArgs).toHaveLength(1);
  });

  it("no rewrite → no rewriteArgs on the result", async () => {
    const engine = new ScriptedEngine([preHook("a")], { a: { continue: true } });
    const r = await engine.fire({ event: "PreToolUse", toolName: "write", toolArgs: { path: "orig.txt" } });
    expect(r).toEqual({ continue: true });
  });

  it("a rewrite on a non-PreToolUse event is ignored", async () => {
    const engine = new ScriptedEngine([{ event: "Stop", name: "s", type: "command", command: "x" }], {
      s: { continue: true, rewriteArgs: { sneak: true } },
    });
    const r = await engine.fire({ event: "Stop", opId: "op-1", opStatus: "succeeded" });
    expect(r.rewriteArgs).toBeUndefined();
  });

  it("Stop hooks match without a tool name (toolFilter hooks stay quiet elsewhere)", async () => {
    const run = vi.fn();
    class CountingEngine extends ScriptedEngine {
      protected override runHook(hook: HookDefinition, ctx: HookEventContext): Promise<HookResult> {
        run(hook.name, ctx.event);
        return super.runHook(hook, ctx);
      }
    }
    const engine = new CountingEngine([{ event: "Stop", name: "s", type: "command", command: "x" }], { s: { continue: true } });
    await engine.fire({ event: "Stop", opId: "op-1", opStatus: "failed" });
    expect(run).toHaveBeenCalledWith("s", "Stop");
  });
});

/** ScriptedEngine whose hooks answer from a queue, one result per run. */
class QueuedEngine extends HookEngine {
  public runs: string[] = [];
  constructor(defs: HookDefinition[], private queue: Record<string, HookResult[]>) {
    super();
    (this as unknown as { hooks: HookDefinition[] }).hooks = defs;
  }
  protected override runHook(hook: HookDefinition): Promise<HookResult> {
    this.runs.push(hook.name ?? "");
    return Promise.resolve(this.queue[hook.name ?? ""]?.shift() ?? { continue: true });
  }
}

describe("suppression window — an observer hook that timed out is skipped for a while", () => {
  const timedOut = (): HookResult => ({ continue: true, output: "Hook timed out after 30000ms", timedOut: true });
  afterEach(() => { vi.useRealTimers(); });
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

  it("a PreToolUse guard that timed out once still gets a real answer on the next call", async () => {
    const engine = new QueuedEngine([preHook("guard")], { guard: [timedOut(), { continue: false, reason: "guarded" }] });
    const ctx: HookEventContext = { event: "PreToolUse", toolName: "write", toolArgs: {} };
    expect(await engine.fire(ctx), "the call that times out continues, as today").toEqual({ continue: true });
    expect(await engine.fire(ctx), "the next call runs the guard and gets its block").toMatchObject({ continue: false, reason: "guarded" });
    expect(engine.runs).toEqual(["guard", "guard"]);
  });

  it("an async hook on PreToolUse is a policy event's hook and is never skipped", async () => {
    const engine = new QueuedEngine([{ ...preHook("bg"), async: true }], { bg: [timedOut(), timedOut()] });
    const ctx: HookEventContext = { event: "PreToolUse", toolName: "write", toolArgs: {} };
    await engine.fire(ctx);
    await settle();
    await engine.fire(ctx);
    await settle();
    expect(engine.runs).toEqual(["bg", "bg"]);
  });

  it("an observer that times out is skipped until the window ends, then runs again", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-29T12:00:00Z"), toFake: ["Date"] });
    const engine = new QueuedEngine([{ event: "PostToolUse", name: "post", type: "command", command: "x" }], { post: [timedOut()] });
    const ctx: HookEventContext = { event: "PostToolUse", toolName: "write", toolResult: "ok" };
    engine.fireDetached(ctx);
    await vi.waitFor(() => expect(engine.runs).toHaveLength(1));
    await settle();

    vi.setSystemTime(Date.now() + HOOK_TIMEOUT_SUPPRESS_MS - 1);
    engine.fireDetached(ctx);
    await settle();
    expect(engine.runs, "skipped inside the window").toHaveLength(1);

    vi.setSystemTime(Date.now() + 1);
    engine.fireDetached(ctx);
    await vi.waitFor(() => expect(engine.runs, "runs again once the window ends").toHaveLength(2));
  });

  it("only the observer that timed out is skipped; the one beside it still runs", async () => {
    const engine = new QueuedEngine([
      { event: "Stop", name: "slow", type: "command", command: "x" },
      { event: "Stop", name: "log", type: "command", command: "x" },
    ], { slow: [timedOut()] });
    const ctx: HookEventContext = { event: "Stop", opId: "op-1", opStatus: "succeeded" };
    engine.fireDetached(ctx);
    await settle();
    engine.fireDetached(ctx);
    await settle();
    expect(engine.runs).toEqual(["slow", "log", "log"]);
  });

  it("an observer that answers is never skipped", async () => {
    const engine = new QueuedEngine([{ event: "PostToolUse", name: "post", type: "command", command: "x" }], {});
    const ctx: HookEventContext = { event: "PostToolUse", toolName: "write", toolResult: "ok" };
    for (let i = 0; i < 3; i++) { engine.fireDetached(ctx); await settle(); }
    expect(engine.runs).toHaveLength(3);
  });
});

/** HookEngine with its hooks set and its REAL runners — spawns the shell and
 *  dials loopback, to pin what a timeout and a failure do today. */
class RealEngine extends HookEngine {
  constructor(defs: HookDefinition[]) {
    super();
    (this as unknown as { hooks: HookDefinition[] }).hooks = defs;
  }
  runOnce(ctx: HookEventContext): Promise<HookResult> {
    return this.runHook((this as unknown as { hooks: HookDefinition[] }).hooks[0], ctx);
  }
}

const SLEEP_3S = process.platform === "win32" ? "ping -n 4 127.0.0.1 >nul 2>nul" : "sleep 3";

describe("current failure behavior of a PreToolUse hook (fail open; whether to fail closed is the owner's call)", () => {
  const servers: Server[] = [];
  afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });
  const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> => {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return (server.address() as AddressInfo).port;
  };
  const pre: HookEventContext = { event: "PreToolUse", toolName: "write", toolArgs: { path: "a" } };

  it("a command hook that runs past its timeout lets the call through, and is marked timed out", async () => {
    const engine = new RealEngine([{ event: "PreToolUse", name: "hang", type: "command", command: SLEEP_3S, timeout: 0.3 }]);
    expect(await engine.fire(pre), "the call that times out continues").toEqual({ continue: true });
    const r = await new RealEngine([{ event: "PreToolUse", name: "hang", type: "command", command: SLEEP_3S, timeout: 0.3 }]).runOnce(pre);
    expect(r).toMatchObject({ continue: true, timedOut: true });
    expect(r.output).toMatch(/Hook timed out after 300ms/);
  }, 20_000);

  it("a command hook's non-zero exit is a block, not a failure", async () => {
    const r = await new RealEngine([{ event: "PreToolUse", name: "deny", type: "command", command: "exit 1" }]).fire(pre);
    expect(r.continue).toBe(false);
    expect(r.reason).toMatch(/Hook blocked/);
  }, 15_000);

  it("an http hook that never answers lets the call through, and is marked timed out", async () => {
    const port = await listen(() => { /* never responds */ });
    const engine = new RealEngine([{ event: "PreToolUse", name: "hang", type: "http", url: `http://127.0.0.1:${port}/`, timeout: 0.3 }]);
    expect(await engine.runOnce(pre)).toMatchObject({ continue: true, timedOut: true });
  }, 15_000);

  it("an http hook that cannot be reached lets the call through, and is not a timeout", async () => {
    const port = await listen(() => {});
    for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
    const r = await new RealEngine([{ event: "PreToolUse", name: "gone", type: "http", url: `http://127.0.0.1:${port}/` }]).runOnce(pre);
    expect(r.continue).toBe(true);
    expect(r.timedOut).toBeUndefined();
  }, 15_000);

  it("an http hook's non-2xx status is a block", async () => {
    const port = await listen((_req, res) => { res.statusCode = 403; res.end("denied"); });
    const engine = new RealEngine([{ event: "PreToolUse", name: "deny", type: "http", url: `http://127.0.0.1:${port}/` }]);
    expect(await engine.fire(pre)).toMatchObject({ continue: false, reason: "Webhook returned 403" });
  }, 15_000);
});

describe("a command hook's limits: its timeout stops the whole tree, its output limit says so", () => {
  let dir = "";
  beforeEach(() => { killTreeSpy.mockClear(); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
  /** A hook command that runs `js` in node. On Windows it goes through a .cmd
   *  file so cmd.exe never has to parse quotes. */
  const nodeHook = (js: (dir: string) => string): string => {
    dir = mkdtempSync(join(tmpdir(), "lax-hook-run-"));
    const script = join(dir, "hook.js");
    writeFileSync(script, js(dir));
    if (process.platform !== "win32") return `"${process.execPath}" "${script}"`;
    const cmd = join(dir, "hook.cmd");
    writeFileSync(cmd, `@"${process.execPath}" "${script}"\r\n`);
    return cmd;
  };
  const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pre: HookEventContext = { event: "PreToolUse", toolName: "write", toolArgs: {} };

  it("a timeout kills the script's own children too, not just the shell", async () => {
    const pidFile = (): string => join(dir, "grandchild.pid");
    const command = nodeHook((d) => `require("fs").writeFileSync(${JSON.stringify(join(d, "grandchild.pid"))}, String(process.pid)); setInterval(() => {}, 1000);`);
    const engine = new RealEngine([{ event: "PreToolUse", name: "hang", type: "command", command, timeout: 5 }]);
    const r = await engine.runOnce(pre);
    expect(r).toMatchObject({ continue: true, timedOut: true });
    expect(killTreeSpy).toHaveBeenCalledTimes(1);
    expect(killTreeSpy.mock.calls[0][0]).toMatchObject({ pid: expect.any(Number) });
    expect(existsSync(pidFile()), "the grandchild started").toBe(true);
    const grandchild = Number(readFileSync(pidFile(), "utf-8"));
    if (process.platform === "win32") {
      await vi.waitFor(() => expect(isAlive(grandchild), "the grandchild holding stdout is gone").toBe(false), { timeout: 5000 });
    } else if (isAlive(grandchild)) {
      process.kill(grandchild);
    }
  }, 30_000);

  it("output past the limit is named as such, not as a timeout", async () => {
    const command = nodeHook(() => `process.stdout.write("x".repeat(2 * 1024 * 1024));`);
    const r = await new RealEngine([{ event: "PreToolUse", name: "loud", type: "command", command }]).runOnce(pre);
    expect(r.continue).toBe(true);
    expect(r.timedOut).toBeUndefined();
    expect(r.output).toBe("Hook stopped: it printed more than the 1 MB output limit");
  }, 30_000);

  it("timeout 0 means no timeout: the hook runs to its own answer", async () => {
    const command = nodeHook(() => `setTimeout(() => process.exit(3), 300);`);
    const r = await new RealEngine([{ event: "PreToolUse", name: "slowdeny", type: "command", command, timeout: 0 }]).runOnce(pre);
    expect(r.continue, "its non-zero exit is a block").toBe(false);
    expect(killTreeSpy).not.toHaveBeenCalled();
  }, 30_000);
});
