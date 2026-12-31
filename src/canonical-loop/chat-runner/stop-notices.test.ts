import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkpointStopNotice, deadlineStopNotice, maxTurnsStopNotice } from "./stop-notices.js";

describe("stop notices", () => {
  it("names the turn budget when the error carries it", () => {
    expect(maxTurnsStopNotice("maxTurns=40 reached")).toEqual({
      delta: `\n\nI reached the 40-iteration checkpoint, so I stopped here instead of running forever. Say "continue" and I'll pick up from the work already done.`,
      stopped: {
        type: "stopped",
        reason: `Paused at 40 iterations. Say "continue" to keep going.`,
        debug: "max_turns_exceeded: maxTurns=40 reached",
        firedBy: "iteration-budget",
      },
    });
    expect(maxTurnsStopNotice("no count").stopped.reason).toBe(`Paused at the iteration checkpoint. Say "continue" to keep going.`);
  });

  it("says how long the op ran when the deadline stopped it", () => {
    const notice = deadlineStopNotice({ elapsedMs: 5_400_000 }, "maxWallTimeMs=5400000");
    expect(notice.delta).toContain("I stopped here after 1 hour 30 minutes — that's the time limit");
    expect(notice.stopped).toEqual({
      type: "stopped",
      reason: `Stopped after 1 hour 30 minutes — time limit for one request reached. Say "continue" to keep going, or change the limit in Settings → AI & Models → Time limit per request.`,
      debug: "deadline_exceeded: maxWallTimeMs=5400000",
      firedBy: "wall-clock",
    });
    expect(deadlineStopNotice({}, "x").stopped.reason).toMatch(/^Stopped — time limit/);
  });

  it("sends the reader of a time-limit stop to the setting by the names on the page, and no other stop", () => {
    const place = "Settings → AI & Models → Time limit per request";
    const { delta, stopped } = deadlineStopNotice({ elapsedMs: 7_200_000 }, "x");
    expect(delta).toContain(place);
    expect(stopped.reason).toContain(place);

    const page = readFileSync(new URL("../../../public/app.html", import.meta.url), "utf8");
    const [, tab, label] = place.split(" → ");
    const pill = page.match(/data-tab="([^"]+)"[^>]*>AI &amp; Models</);
    expect(pill, `no "${tab}" tab in Settings`).not.toBeNull();
    const pane = page.split(`id="stab-${pill![1]}"`)[1].split(/id="stab-/)[0];
    expect(pane).toContain(`for="cfg-request-time-limit">${label}`);

    const others = [
      maxTurnsStopNotice("maxTurns=40 reached"), maxTurnsStopNotice("no count"), checkpointStopNotice({}, 40),
      ...["dry-checkpoints", "spend-ceiling", "token-ceiling"].map((stopReason) => checkpointStopNotice({ stopReason }, 40)),
    ];
    for (const n of others) expect(n.delta + n.stopped.reason).not.toContain("Time limit per request");
  });

  it("names the checkpoint's stop reason, and falls back to the turn count", () => {
    expect(checkpointStopNotice({ stopReason: "spend-ceiling", stopDetail: "$5 of $5" }, 40)).toEqual({
      delta: `\n\nI stopped here to stay inside your spend budget ($5 of $5). You can raise it in Settings. The work so far is saved; say "continue" and I'll pick it up from there.`,
      stopped: {
        type: "stopped",
        reason: `Stopped — spend budget reached. Say "continue" to keep going.`,
        debug: "$5 of $5",
        firedBy: "iteration-budget",
      },
    });
    expect(checkpointStopNotice({}, 40).stopped).toEqual({
      type: "stopped",
      reason: `Checkpoint reached after 40 iterations. Say "continue" to keep going.`,
      firedBy: "iteration-budget",
    });
  });
});
