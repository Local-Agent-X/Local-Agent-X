import { describe, expect, it, vi } from "vitest";

let injects = false;
let drive = false;
vi.mock("../agent-loop/inject-queue.js", () => ({ hasInjects: () => injects }));
vi.mock("../drive-mode/turn-surface.js", () => ({ isDriveTurn: () => drive }));

const { afterRunning, isRunning, returnAtOf, runReturningAt, MAX_RETURN_AT_MS } = await import("./computer-running.js");

const ok = (content: string) => ({ content });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An action that runs `ms` unless stopped, and says which. */
function timed(ms: number) {
  return (signal: AbortSignal) => new Promise<{ content: string; isError?: boolean }>((resolve) => {
    const t = setTimeout(() => resolve(ok(`ran ${ms} ms`)), ms);
    signal.addEventListener("abort", () => { clearTimeout(t); resolve({ content: `stopped: ${String(signal.reason)}`, isError: true }); });
  });
}

describe("return_at_ms", () => {
  it("reads 0, missing and junk as none, and caps the rest", () => {
    expect(returnAtOf(undefined)).toBe(0);
    expect(returnAtOf(0)).toBe(0);
    expect(returnAtOf("x")).toBe(0);
    expect(returnAtOf(-5)).toBe(0);
    expect(returnAtOf(800.4)).toBe(800);
    expect(returnAtOf(99_999)).toBe(MAX_RETURN_AT_MS);
  });

  it("hands back early while the action keeps running, and the next waits for it", async () => {
    const t0 = Date.now();
    const first = await runReturningAt("s1", "sequence", 40, undefined, timed(150));
    expect(first).toBeNull();
    expect(Date.now() - t0).toBeLessThan(120);
    expect(isRunning("s1")).toBe(true);
    const line = await afterRunning("s1");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(line).toBe("The sequence that was still running finished: ran 150 ms");
    expect(isRunning("s1")).toBe(false);
    expect(await afterRunning("s1")).toBe("");
  });

  it("returns the result itself when the action ends first", async () => {
    const r = await runReturningAt("s2", "press", 200, undefined, timed(10));
    expect(r).toEqual(ok("ran 10 ms"));
    expect(isRunning("s2")).toBe(false);
  });

  it("keeps chats apart", async () => {
    await runReturningAt("s3", "wait", 10, undefined, timed(100));
    expect(isRunning("s3")).toBe(true);
    expect(isRunning("other")).toBe(false);
    await afterRunning("s3");
  });

  it("a stop of the turn stops the running action", async () => {
    const turn = new AbortController();
    await runReturningAt("s4", "sequence", 10, turn.signal, timed(5_000));
    turn.abort("stopped by user");
    expect(await afterRunning("s4")).toBe("The sequence that was still running ended: stopped: stopped by user");
  });

  it("a stop while the next action waits stops the running one", async () => {
    await runReturningAt("s5", "sequence", 10, undefined, timed(5_000));
    const next = new AbortController();
    const waiting = afterRunning("s5", next.signal);
    next.abort("stop");
    expect(await waiting).toMatch(/ended: stopped: stop/);
  });

  it("in a Handler turn the user's words stop it after its batch is gone", async () => {
    drive = true;
    try {
      await runReturningAt("s6", "sequence", 10, undefined, timed(5_000));
      injects = true;
      const line = await afterRunning("s6");
      expect(line).toMatch(/ended: stopped:/);
    } finally {
      drive = false;
      injects = false;
    }
  });

  it("a thrown action reads as failed, not as a crash", async () => {
    await runReturningAt("s7", "type", 10, undefined, async () => { await sleep(30); throw new Error("driver gone"); });
    expect(await afterRunning("s7")).toBe("The type that was still running ended: Computer action failed: driver gone");
  });
});
