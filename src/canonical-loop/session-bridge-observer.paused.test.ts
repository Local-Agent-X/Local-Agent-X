import { afterEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { writeOp } from "../ops/op-store.js";
import { listOpsForSession, releaseOpFromSession, trackOpForSession } from "../ops/session-bridge.js";
import { collectCanonicalBrowserEvents, recordCanonicalEvent } from "./session-bridge-observer.js";
import type { CanonicalEvent } from "./types.js";

const opId = "op_obs_paused_1";
const sessionId = "sess-obs-paused";
const paused = { type: "state_changed", opId, body: { from: "running", to: "paused" } } as unknown as CanonicalEvent;

afterEach(() => {
  releaseOpFromSession(opId);
  rmSync(join(getLaxDir(), "operations", opId), { recursive: true, force: true });
});

describe("session-bridge-observer — a suspended worker", () => {
  it("shows why it stopped on a resumable card and stays bound to its session", () => {
    writeOp({
      id: opId, type: "research", status: "running",
      canonical: { suspension: { reason: "blocked", detail: "\n\nNeeds a sign-in" } },
    } as never);
    trackOpForSession(opId, sessionId, "look something up");

    expect(collectCanonicalBrowserEvents(paused, sessionId)).toEqual({
      sessionId,
      events: [{ type: "bg_op_progress", opId, status: "blocked", line: "Needs a sign-in", resumable: true }],
    });

    recordCanonicalEvent(paused);
    expect(listOpsForSession(sessionId)).toContain(opId);
  });
});
