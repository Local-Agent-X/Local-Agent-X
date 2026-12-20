/**
 * A drive chat's cursor goes straight to its target; every other chat's
 * glides, as before (input-driver.ts moveMouse / clickMouse `glide`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ fn: string; glide: unknown }> = [];
vi.mock("./input-driver.js", async (orig) => ({
  ...(await orig<typeof import("./input-driver.js")>()),
  moveMouse: vi.fn(async (_x: number, _y: number, _s?: AbortSignal, glide?: boolean) => { calls.push({ fn: "move", glide }); }),
  clickMouse: vi.fn(async (opts: { glide?: boolean }) => { calls.push({ fn: "click", glide: opts.glide }); }),
}));
vi.mock("./computer-control-glow.js", () => ({ withControlGlow: (f: () => Promise<unknown>) => f() }));
// An action names the window in front after it (computer-look.ts withFront):
// the test asks no real desktop which one that is.
vi.mock("./computer-frame.js", async (orig) => ({
  ...(await orig<typeof import("./computer-frame.js")>()),
  frontWindow: vi.fn(async () => null),
}));

const { computerTool } = await import("./input-tools.js");

beforeEach(() => { calls.length = 0; });

describe("computer: does the cursor glide?", () => {
  it("not in a drive chat", async () => {
    await computerTool.execute({ action: "move", x: 10, y: 20, _sessionId: "drive-1" });
    await computerTool.execute({ action: "click", x: 10, y: 20, _sessionId: "drive-1" });
    expect(calls).toEqual([{ fn: "move", glide: false }, { fn: "click", glide: false }]);
  });

  it("in any other chat, as it always has", async () => {
    await computerTool.execute({ action: "move", x: 10, y: 20, _sessionId: "default" });
    await computerTool.execute({ action: "click", x: 10, y: 20, _sessionId: "chat-abc" });
    expect(calls).toEqual([{ fn: "move", glide: true }, { fn: "click", glide: true }]);
  });
});
