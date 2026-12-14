// What a running agent is doing now, for the chat that asks. Its output lines
// only grow when a tool starts, so a model writing eight files in one call was
// four minutes of nothing, and a build's lead told its owner the worker
// "looks stalled" while it was working (Shop Helper, 2026-11-28).
import { describe, expect, it } from "vitest";
import { buildAgentStatus, describeAgentNow, noteAgentNow } from "./handler-status.js";
import type { FieldAgent } from "./handler-types.js";

const T0 = 1_800_000_000_000;
const agent = (over: Partial<FieldAgent> = {}): FieldAgent =>
  ({ id: "field-agent-1", name: "Chunk 1", role: "implementer", status: "working", output: [], startedAt: T0, tokensUsed: 0, messageQueue: [], ...over }) as unknown as FieldAgent;

describe("describeAgentNow", () => {
  it("says nothing for a run that has not said what it is doing, or has finished", () => {
    expect(describeAgentNow(agent(), T0)).toBeUndefined();
    const done = agent({ status: "succeeded" } as Partial<FieldAgent>);
    noteAgentNow(done, "model", undefined, T0);
    expect(describeAgentNow(done, T0 + 5_000)).toBeUndefined();
  });

  it("a turn handed to the model reads as working, with how long", () => {
    const a = agent();
    noteAgentNow(a, "model", undefined, T0);
    expect(describeAgentNow(a, T0 + 130_000)).toBe("working: waiting on its model's reply for 2m 10s (a long reply can be several minutes of writing files)");
  });

  it("a model writing a tool call keeps the time its reply began, and says when it was last heard", () => {
    const a = agent();
    noteAgentNow(a, "model", undefined, T0);
    noteAgentNow(a, "writing", "write", T0 + 60_000);
    noteAgentNow(a, "writing", "write", T0 + 218_000);
    expect(describeAgentNow(a, T0 + 220_000)).toBe("working: its model is writing a write call, 3m 40s into this reply, last heard from 2s ago");
  });

  it("a running tool is named, timed from when it started", () => {
    const a = agent();
    noteAgentNow(a, "model", undefined, T0);
    noteAgentNow(a, "tool", "bash", T0 + 30_000);
    expect(describeAgentNow(a, T0 + 42_000)).toBe("running bash for 12s");
    // The next model call starts its own clock.
    noteAgentNow(a, "model", undefined, T0 + 50_000);
    noteAgentNow(a, "writing", "edit", T0 + 55_000);
    expect(describeAgentNow(a, T0 + 60_000)).toContain("10s into this reply");
  });

  // A finished run whose work the harness was still testing read "waiting on its
  // model's reply for 25m": the run's last step, not what was happening (2026-12-13).
  it("a run whose work is being checked before merging says so, timed from the check's start", () => {
    const a = agent();
    noteAgentNow(a, "model", undefined, T0);
    noteAgentNow(a, "merging", undefined, T0 + 60_000);
    expect(describeAgentNow(a, T0 + 25 * 60_000 + 60_000)).toBe("checking its work before merging it (tests and review), for 25m 00s");
  });
});

describe("buildAgentStatus", () => {
  it("carries what the run is doing now only when it has said", () => {
    expect(buildAgentStatus(agent()).now).toBeUndefined();
    const a = agent();
    noteAgentNow(a, "tool", "bash", Date.now());
    expect(buildAgentStatus(a).now).toMatch(/^running bash for \d+s$/);
  });

  it("carries the latest announced step, without a clock, while the run is live", () => {
    const a = agent();
    expect(buildAgentStatus(a).step).toBeUndefined();
    a.nowLine = "running glob";
    expect(buildAgentStatus(a).step).toBe("running glob");
    a.status = "succeeded";
    expect(buildAgentStatus(a).step).toBeUndefined();
  });
});
