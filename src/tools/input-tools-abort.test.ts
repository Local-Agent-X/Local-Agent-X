/**
 * An action the user's own words stopped (drive-mode/barge-in.ts) says so,
 * so the model reads them instead of taking it for a stop of the turn.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("./input-driver.js", async (orig) => {
  const real = await orig<typeof import("./input-driver.js")>();
  return { ...real, typeOnDesktop: vi.fn(async () => { throw new real.InputAbortError(); }) };
});
vi.mock("./computer-control-glow.js", () => ({ withControlGlow: (f: () => Promise<unknown>) => f() }));

const { computerTool } = await import("./input-tools.js");
const { USER_SPOKE } = await import("./input-driver.js");

const stopped = (reason?: string) => { const c = new AbortController(); c.abort(reason); return c.signal; };

describe("computer: an action stopped partway", () => {
  it("by the user's words, says they spoke", async () => {
    const r = await computerTool.execute({ action: "type", text: "hello", _sessionId: "drive-1" }, stopped(USER_SPOKE));
    expect(r).toMatchObject({ isError: true, content: expect.stringMatching(/^Stopped partway: the user spoke/) });
  });

  it("by a stop of the turn, says it stopped", async () => {
    const r = await computerTool.execute({ action: "type", text: "hello", _sessionId: "drive-1" }, stopped());
    expect(r).toEqual({ content: "Input action stopped.", isError: true });
  });
});
