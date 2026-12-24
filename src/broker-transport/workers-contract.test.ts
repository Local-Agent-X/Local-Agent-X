// The desktop's worker events and snapshot against the phone's half of the contract
// (vendor/workers.ts). Like chat-contract.test.ts, the event checks are compile-time:
// `npm run build` typechecks this file, so a bg_op_* change that an installed phone
// would drop or misread fails the build.

import { describe, expect, it } from "vitest";
import type { ServerEvent } from "../types/server-events.js";
import type { WorkerEvent } from "./vendor/protocol.js";
import { parseWorkerFrames, parseWorkersSnapshot } from "./vendor/protocol.js";
import { buildWorkersSnapshot } from "../chat-ws/workers-snapshot.js";

type PhoneReads = WorkerEvent["type"];
type Emitted<T> = Extract<ServerEvent, { type: T }>;
/** true when the desktop emits `T` and every variant it emits fits the phone's shape. */
type Fits<T extends PhoneReads> = [Emitted<T>] extends [never]
  ? false
  : [Emitted<T>] extends [Extract<WorkerEvent, { type: T }>]
    ? true
    : false;

const fits: { [T in PhoneReads]: Fits<T> } = {
  bg_op_queued: true,
  bg_op_started: true,
  bg_op_progress: true,
  bg_op_completed: true,
};

describe("workers contract with the phone", () => {
  it("every worker event the phone reads is emitted in a shape it accepts", () => {
    expect(Object.values(fits).every(Boolean)).toBe(true);
  });

  it("a paused worker's progress event keeps its status on the phone", () => {
    const event: ServerEvent = { type: "bg_op_progress", opId: "op", line: "Operation paused", status: "paused", resumable: true };
    expect(parseWorkerFrames({ type: "event", sessionId: "s", event })).toEqual([
      { sessionId: "s", event: { type: "bg_op_progress", opId: "op", line: "Operation paused", status: "paused" } },
    ]);
  });

  it("the snapshot the desktop sends parses whole on the phone, autopilot runs included once", () => {
    const frame = buildWorkersSnapshot({
      canonical: () => [
        { opId: "op_1", sessionId: "s1", task: "Build", status: "running", opType: "app_build", lastLine: "✓ turn 2 · write", totalTokens: 9000 },
        { opId: "op_ap_1", sessionId: "s1", task: "Improve", status: "paused" },
      ],
      autopilot: () => [{ id: "op_ap_1", topic: "Improve" }, { id: "op_ap_2" }],
      agents: () => [{ id: "field-agent-1-x", name: "Recipe library", task: "Build the recipe library", sessionId: "s1", startedAt: Date.UTC(2026, 9, 26) }],
    });
    expect(parseWorkersSnapshot(JSON.parse(JSON.stringify(frame)))).toEqual({
      type: "workers_snapshot",
      workers: [
        { opId: "op_1", sessionId: "s1", task: "Build", status: "running", opType: "app_build", lastLine: "✓ turn 2 · write", totalTokens: 9000 },
        { opId: "op_ap_1", sessionId: "s1", task: "Improve", status: "paused" },
        { opId: "op_ap_2", sessionId: "autopilot", task: "Autopilot", status: "running" },
        // A named agent is listed by the id its card carries, so a client can end a card the snapshot leaves out.
        { opId: "field-agent-1-x", sessionId: "s1", task: "Build the recipe library", name: "Recipe library", status: "running", opType: "agent_spawn", startedAt: "2026-10-26T00:00:00.000Z" },
      ],
    });
  });

  // A running build orchestrator is neither a canonical op nor a named agent;
  // left out, a client ended its card while the build ran (2026-11-23).
  it("lists a running build orchestrator by the op id its card carries", () => {
    const frame = buildWorkersSnapshot({
      canonical: () => [],
      autopilot: () => [],
      agents: () => [],
      orchestrators: () => [{ opId: "op_orch_1", projectDir: "C:/apps/label-check", sessionId: "s1", startedAt: Date.UTC(2026, 10, 23) }],
    });
    expect(parseWorkersSnapshot(JSON.parse(JSON.stringify(frame)))).toEqual({
      type: "workers_snapshot",
      workers: [
        { opId: "op_orch_1", sessionId: "s1", task: "Build label-check", status: "running", opType: "orchestrator", startedAt: "2026-11-23T00:00:00.000Z" },
      ],
    });
  });

  // A paused build is on disk, not running: its card stays, with Resume, on
  // the desktop and the phone, after a reload or a restart (run-control.ts).
  it("lists a paused build as paused", () => {
    const frame = buildWorkersSnapshot({
      canonical: () => [],
      autopilot: () => [],
      agents: () => [],
      orchestrators: () => [{ opId: "op_orch_2", projectDir: "C:/apps/label-check-sol", sessionId: "s1", startedAt: Date.UTC(2026, 10, 25), paused: true }],
    });
    expect(parseWorkersSnapshot(JSON.parse(JSON.stringify(frame)))?.workers).toEqual([
      expect.objectContaining({ opId: "op_orch_2", task: "Build label-check-sol", status: "paused" }),
    ]);
  });

  // A named agent's op is not in the canonical listing, so its row carried no
  // line, and the phone's Activity for a worker four hours in read "Nothing yet"
  // (2026-12-13). Its row says its latest step, with no clock in it: the phone
  // adds a changed line to Activity, and "waiting on its model's reply for 7s"
  // changed on every snapshot, so the log filled with the same wait.
  it("a named agent's row carries its latest step", () => {
    const frame = buildWorkersSnapshot({
      canonical: () => [],
      autopilot: () => [],
      agents: () => [
        { id: "field-agent-8-x", name: "Code worker", task: "Fix", sessionId: "s1", startedAt: Date.UTC(2026, 11, 13), step: "checking its work before merging it (tests and review)" },
        { id: "field-agent-9-x", name: "Code worker", task: "Fix", sessionId: "s1", startedAt: Date.UTC(2026, 11, 13) },
      ],
    });
    const workers = parseWorkersSnapshot(JSON.parse(JSON.stringify(frame)))?.workers ?? [];
    expect(workers.map((w) => [w.opId, w.lastLine])).toEqual([
      ["field-agent-8-x", "checking its work before merging it (tests and review)"],
      ["field-agent-9-x", undefined],
    ]);
  });

  // After a page load the panel is drawn from this list alone: a chunk worker
  // without its orchestrator as parent was its own card, and the orchestrator
  // read STALLED while the worker ran (label-check, 2026-11-23).
  // The snapshot is the reply to the Pause, sent while the build is still
  // stopping. Read as "running", it was the only thing a phone on another chat
  // was told, and the card never changed (2026-11-26).
  it("a build told to pause reads paused at once, and one told to cancel is gone", () => {
    const frame = buildWorkersSnapshot({
      canonical: () => [],
      autopilot: () => [],
      agents: () => [],
      orchestrators: () => [
        { opId: "op_orch_3", projectDir: "C:/apps/label-check-grok", sessionId: "s1", startedAt: Date.UTC(2026, 10, 26), stopping: "paused" },
        { opId: "op_orch_4", projectDir: "C:/apps/shop-helper", sessionId: "s2", startedAt: Date.UTC(2026, 10, 26), stopping: "cancelled" },
      ],
    });
    expect(frame.workers.map((w) => [w.opId, w.status])).toEqual([["op_orch_3", "paused"]]);
    expect(parseWorkersSnapshot(JSON.parse(JSON.stringify(frame)))?.workers[0]?.status).toBe("paused");
  });

  it("lists a named agent under the run that started it", () => {
    const frame = buildWorkersSnapshot({
      canonical: () => [],
      autopilot: () => [],
      agents: () => [{ id: "field-agent-11-x", name: "Chunk 13/13", task: "Chunk 13/13: Pharmacist card", sessionId: "s1", startedAt: Date.UTC(2026, 10, 23), parentAgentId: "op_orch_1" }],
      orchestrators: () => [{ opId: "op_orch_1", projectDir: "C:/apps/label-check", sessionId: "s1", startedAt: Date.UTC(2026, 10, 23) }],
    });
    const parsed = parseWorkersSnapshot(JSON.parse(JSON.stringify(frame)));
    expect(parsed?.workers.find((w) => w.opId === "field-agent-11-x")).toMatchObject({ parentOpId: "op_orch_1", opType: "agent_spawn" });
  });

  // The phone's worker cards drew "same files as …" beside the desktop's SAME
  // FILES list. Who overlaps whom is the agents' to settle, so the snapshot
  // never says it, whatever the claim rows hold (2026-12-24).
  it("a worker's row says what it is changing, never who else is in the same files, and the phone reads it", () => {
    const frame = buildWorkersSnapshot({
      canonical: () => [{ opId: "op_1", sessionId: "s1", task: "Build", status: "running" }, { opId: "op_2", sessionId: "s1", task: "Docs", status: "running" }],
      autopilot: () => [],
      agents: () => [{ id: "field-agent-1-x", name: "Fix STT", sessionId: "s1", startedAt: Date.UTC(2026, 9, 26) }],
      claims: () => [
        { sessionId: "chat-x", opId: "op_1", areas: ["src/app/"] },
        // A named agent's holder is its run session, `agent-<id>`. The extra field is what an older row carried.
        { sessionId: "agent-field-agent-1-x", opId: "op_inner", areas: ["src/voice/stt.ts"], clashesWith: ["Voice chat"] } as { sessionId: string; opId: string; areas: string[] },
      ],
    });
    const parsed = parseWorkersSnapshot(JSON.parse(JSON.stringify(frame)))!;
    expect(parsed.workers.map((w) => [w.opId, w.areas, w.clashesWith])).toEqual([
      ["op_1", ["src/app/"], undefined],
      ["op_2", undefined, undefined],
      ["field-agent-1-x", ["src/voice/stt.ts"], undefined],
    ]);
    expect(JSON.stringify(frame)).not.toContain("clashesWith");
  });
});
