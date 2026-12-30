import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../types.js";

vi.mock("./computer-frame.js", async (orig) => {
  const real = await orig<typeof import("./computer-frame.js")>();
  return {
    ...real,
    captureLook: vi.fn(async (sessionId: string) => {
      const frame = real.frameOf({ index: 0, x: 0, y: 0, width: 1920, height: 1080 }, { width: 1280, height: 720 });
      real.recordFrame(sessionId, frame);
      return { b64: "QUJD", mime: "image/jpeg" as const, frame, window: 'Focused window: "Notepad" on monitor index 0.' };
    }),
    frontWindow: vi.fn(async () => ({ title: "Untitled - Paint", x: 0, y: 0, width: 800, height: 600 })),
  };
});

/** The chat's measured think; each test of the hand-back sets its own. */
let think = 4_000;
vi.mock("./computer-running.js", async (orig) => ({
  ...await orig<typeof import("./computer-running.js")>(),
  thinkMs: () => think,
}));

vi.mock("./computer-controls.js", () => ({ lookControlsText: vi.fn(async () => 'Controls in "Notepad": edit "Text editor"') }));

import { clearFrame, frameOf, frontWindow, recordFrame } from "./computer-frame.js";
import { desktopPoints, framed, FRONT_TITLE_TIMEOUT_MS } from "./computer-look.js";

const SID = "look-test";
const withSession = (args: Record<string, unknown>) => ({ ...args, _sessionId: SID });

function recorder() {
  const calls: Record<string, unknown>[] = [];
  const tool: ToolDefinition = {
    name: "computer_click", description: "", parameters: { type: "object", properties: {} },
    async execute(args) { calls.push(args); return { content: "Clicked." }; },
  };
  return { calls, tool: framed(tool) };
}

afterEach(() => clearFrame(SID));

describe("desktopPoints", () => {
  it("leaves desktop-space points alone", () => {
    expect(desktopPoints({ x: 5, y: 6 }, SID)).toEqual({ args: { x: 5, y: 6 } });
  });

  it("maps every point pair from the session's last screenshot", () => {
    recordFrame(SID, frameOf({ index: 1, x: 1920, y: 0, width: 1920, height: 1080 }, { width: 960, height: 540 }));
    const placed = desktopPoints({ space: "screenshot", x: 100, y: 50, from_x: 0, from_y: 0, to_x: 960, to_y: 540 }, SID);
    expect(placed).toEqual({ args: { space: "screenshot", x: 2120, y: 100, from_x: 1920, from_y: 0, to_x: 3840, to_y: 1080 } });
  });

  it("refuses screenshot space when the chat has no screenshot, rather than guessing", () => {
    const placed = desktopPoints({ space: "screenshot", x: 1, y: 1 }, SID);
    expect("refusal" in placed && placed.refusal).toMatch(/screen_capture/);
  });
});

describe("framed", () => {
  it("hands the action desktop pixels when the model gave screenshot pixels", async () => {
    recordFrame(SID, frameOf({ index: 0, x: 0, y: 0, width: 1920, height: 1080 }, { width: 960, height: 540 }));
    const { calls, tool } = recorder();
    await tool.execute(withSession({ action: "click", space: "screenshot", x: 400, y: 300 }));
    expect(calls[0]).toMatchObject({ x: 800, y: 600 });
  });

  it("does not run the action when its points can't be placed", async () => {
    const { calls, tool } = recorder();
    const r = await tool.execute(withSession({ space: "screenshot", x: 1, y: 1 }));
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("returns the screen after the action with look:true, and records it as the new frame", async () => {
    const { tool } = recorder();
    const r = await tool.execute(withSession({ x: 10, y: 10, look: true })) as { content: string; _image?: { b64: string; screen?: unknown } };
    expect(r._image?.b64).toBe("QUJD");
    expect(r._image?.screen).toEqual({ id: "monitor 0" });
    expect(r.content).toContain("Clicked.");
    expect(r.content).toContain("1280x720");
    expect(r.content).toContain('Focused window: "Notepad"');
    // The next screenshot-space call measures from that frame.
    expect(desktopPoints({ space: "screenshot", x: 640, y: 360 }, SID)).toEqual({ args: { space: "screenshot", x: 960, y: 540 } });
  });

  it("sends no image without look, and still names the window in front", async () => {
    const { tool } = recorder();
    const r = await tool.execute(withSession({ x: 10, y: 10 })) as { content: string; _image?: unknown };
    expect(r._image).toBeUndefined();
    expect(r.content).toBe('Clicked.\nFocused window: "Untitled - Paint".');
  });

  it("leaves the window out rather than wait on a query that does not answer", async () => {
    vi.mocked(frontWindow).mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const { tool } = recorder();
      const pending = tool.execute(withSession({ x: 10, y: 10 }));
      await vi.advanceTimersByTimeAsync(FRONT_TITLE_TIMEOUT_MS);
      expect((await pending).content).toBe("Clicked.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the window out where the OS will not say", async () => {
    vi.mocked(frontWindow).mockResolvedValueOnce(null);
    const { tool } = recorder();
    expect((await tool.execute(withSession({ x: 10, y: 10 }))).content).toBe("Clicked.");
  });
});

describe("look_controls", () => {
  it("returns the front window's controls after the action, and no picture", async () => {
    const { tool } = recorder();
    const result = await tool.execute(withSession({ x: 1, y: 2, look_controls: true }));
    expect(result.content).toBe('Clicked.\nControls in "Notepad": edit "Text editor"');
    expect((result as { _image?: unknown })._image).toBeUndefined();
  });
});

describe("a run of keys hands back before it ends", () => {
  /** A sequence that plans `plannedMs` of keys and really takes `ms`. */
  afterEach(() => { think = 4_000; });

  function playing(ms: number, plannedMs = 1_000) {
    const order: string[] = [];
    const tool: ToolDefinition = {
      name: "computer_sequence", description: "", parameters: { type: "object", properties: {} },
      async execute(args) {
        order.push(`start ${String(args.n)}`);
        await new Promise((r) => setTimeout(r, ms));
        order.push(`end ${String(args.n)}`);
        if (args.fail) return { content: `Could not play ${String(args.n)}.`, isError: true };
        return { content: `Played ${String(args.n)}.` };
      },
    };
    const steps = [{ keys: ["right"], at_ms: 0, hold_ms: plannedMs }];
    return { order, steps, tool: framed(tool) };
  }

  it("hands the look back mid-run, and the next action starts when it ends, opening with how it ended", async () => {
    // 1000 ms planned, a 500 ms think: back at 500 ms, the run's middle.
    think = 500;
    const { order, steps, tool } = playing(900);
    const t0 = Date.now();
    const first = await tool.execute(withSession({ n: 1, steps, look: true })) as { content: string; _image?: { b64: string } };
    expect(Date.now() - t0).toBeLessThan(880);
    expect(first.content).toMatch(/^The sequence is still running: 500 ms in, about 500 ms left\./);
    expect(first._image?.b64).toBe("QUJD");
    expect(order).toEqual(["start 1"]);
    const second = await tool.execute(withSession({ n: 2 }));
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    expect(second.content).toMatch(/^The sequence that was still running finished: Played 1\.\nPlayed 2\./);
  });

  it("a failure after a running action keeps its own error first, and still says how that one ended", async () => {
    think = 500;
    const { steps, tool } = playing(700);
    await tool.execute(withSession({ n: 1, steps }));
    const second = await tool.execute(withSession({ n: 2, fail: true }));
    expect(second.isError).toBe(true);
    expect(second.content).toBe("Could not play 2.\nThe sequence that was still running finished: Played 1.");
  });

  it("returns the action's own result when it ends before the hand-back", async () => {
    const { steps, tool } = playing(5);
    const r = await tool.execute(withSession({ n: 1, steps }));
    expect(r.content).toBe('Played 1.\nFocused window: "Untitled - Paint".');
  });

  it("plays a run to its end when one think before it ends is before its middle", async () => {
    // The Mario run that lost: 3 s of jumps, a 4.5 s think. A look 300 ms in
    // showed where the jumps started, so every move was planned one move late.
    think = 4_500;
    const { steps, tool } = playing(60, 3_000);
    expect((await tool.execute(withSession({ n: 1, steps }))).content).toMatch(/^Played 1\./);
  });

  it("does not hand a short run back early", async () => {
    const { steps, tool } = playing(40, 600);
    expect((await tool.execute(withSession({ n: 1, steps }))).content).toMatch(/^Played 1\./);
  });
});
