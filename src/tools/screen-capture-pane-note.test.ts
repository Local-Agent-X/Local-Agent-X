// A whole-monitor capture runs whether or not this session has an in-app
// browser view; with one open, its result says how to see that pane instead.
// The capture used to be refused there, on the guess that the agent meant its
// own pane, which refused a user who had asked the agent to drive their
// desktop (2026-12-15).
import { afterEach, describe, expect, it, vi } from "vitest";

let live = new Set<string>();
vi.mock("../browser/instance.js", () => ({ hasInAppBackend: (id: string) => live.has(id) }));

import { inAppViewNote, screenCaptureTool } from "./vision-tools.js";

afterEach(() => { live = new Set(); });

describe("screen_capture with an in-app browser view", () => {
  it("adds a note pointing at the browser's own screenshot, only while this session has a view", async () => {
    live.add("chat-1");
    expect(await inAppViewNote("chat-1")).toMatch(/`browser` \{action:'screenshot'\}/);
    expect(await inAppViewNote("chat-2")).toBe("");
  });

  it("no longer has an override argument to pass", () => {
    expect(Object.keys((screenCaptureTool.parameters as { properties: Record<string, unknown> }).properties)).not.toContain("target");
    expect(screenCaptureTool.description).not.toMatch(/DENIED/);
  });
});
