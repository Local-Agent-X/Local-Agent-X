import { describe, expect, it, vi } from "vitest";

let injects = false;
let drive = false;
vi.mock("../agent-loop/inject-queue.js", () => ({ hasInjects: () => injects }));
vi.mock("../drive-mode/turn-surface.js", () => ({ isDriveTurn: () => drive }));

const {
  afterRunning, isRunning, runReturningAt, MAX_RETURN_AT_MS, handBackAtMs, plannedLengthMs, thinkMs,
  noteCallStarted, noteResultReturned, DEFAULT_THINK_MS,
} = await import("./computer-running.js");

const ok = (content: string) => ({ content });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An action that runs `ms` unless stopped, and says which. */
function timed(ms: number) {
  return (signal: AbortSignal) => new Promise<{ content: string; isError?: boolean }>((resolve) => {
    const t = setTimeout(() => resolve(ok(`ran ${ms} ms`)), ms);
    signal.addEventListener("abort", () => { clearTimeout(t); resolve({ content: `stopped: ${String(signal.reason)}`, isError: true }); });
  });
}

describe("when a run hands back", () => {
  it("measures a sequence to its last key up and a press to its hold; nothing else is a run", () => {
    expect(plannedLengthMs("computer_sequence", { steps: [{ keys: ["right"], at_ms: 0, hold_ms: 1800 }, { keys: ["up"], at_ms: 1500, hold_ms: 600 }] })).toBe(2100);
    expect(plannedLengthMs("computer_sequence", { steps: [{ keys: ["up"], at_ms: 900 }] })).toBe(950); // a tap
    expect(plannedLengthMs("computer_press", { hold_ms: 1500 })).toBe(1500);
    expect(plannedLengthMs("computer_press", { hold_ms: 0 })).toBe(0);
    expect(plannedLengthMs("computer_wait", { ms: 5000 })).toBe(0);
    expect(plannedLengthMs("computer_type", { text: "a long message" })).toBe(0);
  });

  it("hands back one think before the end, only past the run's middle, and not for a short run", () => {
    expect(handBackAtMs(8000, 3000)).toBe(5000);
    expect(handBackAtMs(4500, 2000)).toBe(2500);
    // One think before the end would be before the run's middle: its look
    // would show where the run started (a 3 s run of jumps, a 4.5 s think).
    expect(handBackAtMs(3000, 4500)).toBe(0);
    expect(handBackAtMs(4500, 3000)).toBe(0);
    expect(handBackAtMs(2000, 11_000)).toBe(0);
    expect(handBackAtMs(900, 100)).toBe(0);
    expect(handBackAtMs(1000, 0)).toBe(0); // would hand back at the very end
    expect(handBackAtMs(60_000, 1000)).toBe(MAX_RETURN_AT_MS);
  });

  it("allows for the chat's own think: the median between a result and the next call", async () => {
    expect(thinkMs("think")).toBe(DEFAULT_THINK_MS);
    for (const ms of [600, 900, 700]) {
      noteResultReturned("think");
      await sleep(ms);
      noteCallStarted("think");
    }
    expect(thinkMs("think")).toBeGreaterThanOrEqual(700);
    expect(thinkMs("think")).toBeLessThan(880);
  }, 10_000);

  it("does not count the next call of the same reply as a think", () => {
    noteResultReturned("batch");
    noteCallStarted("batch");
    expect(thinkMs("batch")).toBe(DEFAULT_THINK_MS);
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
