// Who started the work an op belongs to, read up its spawn lineage. The gates
// that use it are tested where they decide (mcp-serve/peer-who-asked.test.ts);
// these hold the walk itself.
import { describe, expect, it } from "vitest";
import { writeOp } from "./op-store.js";
import { LINEAGE_UNREADABLE, forgetWorkStarter, noteWorkStarter, opStarterStamp, rootStarterOf } from "./op-starter.js";
import type { Op } from "./types.js";

let k = 0;
function opOnRecord(over: Partial<Op> = {}): Op {
  const op = {
    id: `op_starter_${process.pid}_${k++}`, type: "freeform", task: "work", contextPack: {} as Op["contextPack"], lane: "background",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] }, ownerId: "local-user", visibility: "private", status: "running",
    createdAt: new Date().toISOString(), attemptCount: 0, ...over,
  } as Op;
  writeOp(op);
  return op;
}

const SAM = { who: "other" as const, by: "Agent X on Office PC" };

describe("rootStarterOf", () => {
  it("answers the op's own stamp, else the nearest one up its lineage", () => {
    const root = opOnRecord({ startedBy: SAM });
    const child = opOnRecord({ parentOpId: root.id });
    const grandchild = opOnRecord({ parentOpId: child.id });
    expect(rootStarterOf(root.id)).toEqual(SAM);
    expect(rootStarterOf(grandchild.id)).toEqual(SAM);
  });

  it("is null for the owner's work, an op with no record and no op", () => {
    const owners = opOnRecord();
    expect(rootStarterOf(opOnRecord({ parentOpId: owners.id }).id)).toBeNull();
    expect(rootStarterOf(opOnRecord({ parentOpId: "op_gone" }).id)).toBeNull();
    expect(rootStarterOf(undefined)).toBeNull();
  });

  // A lineage that cannot be read to its end is never taken for the owner's
  // work: who-asked reads it as unrecorded and asks.
  it("is unreadable, never the owner's, for a lineage that loops back on itself", () => {
    const a = opOnRecord({ id: `op_loop_a_${process.pid}`, parentOpId: `op_loop_b_${process.pid}` });
    opOnRecord({ id: `op_loop_b_${process.pid}`, parentOpId: a.id });
    expect(rootStarterOf(a.id)).toBe(LINEAGE_UNREADABLE);
  });

  it("is unreadable for a lineage longer than any real chain", () => {
    let parent = opOnRecord({ startedBy: SAM });
    for (let i = 0; i < 40; i++) parent = opOnRecord({ parentOpId: parent.id });
    expect(rootStarterOf(parent.id)).toBe(LINEAGE_UNREADABLE);
  });

  it("answers the noted starter of work with an op id and no record (a build orchestration) while it runs", () => {
    const orchestration = `op_build_${process.pid}_${k++}`;
    noteWorkStarter(orchestration, SAM);
    expect(rootStarterOf(orchestration)).toEqual(SAM);
    expect(rootStarterOf(opOnRecord({ parentOpId: orchestration }).id)).toEqual(SAM);
    forgetWorkStarter(orchestration);
    expect(rootStarterOf(orchestration)).toBeNull();
  });

  it("never lets a note stand in for an op on record", () => {
    const owners = opOnRecord();
    noteWorkStarter(owners.id, SAM);
    expect(rootStarterOf(owners.id)).toBeNull();
    forgetWorkStarter(owners.id);
  });
});

describe("opStarterStamp", () => {
  it("records only someone other than the owner", () => {
    expect(opStarterStamp(SAM)).toEqual(SAM);
    expect(opStarterStamp({ who: "owner" })).toBeUndefined();
    expect(opStarterStamp({ who: "app" })).toBeUndefined();
    expect(opStarterStamp(null)).toBeUndefined();
  });
});
