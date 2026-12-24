// The one watcher of every op's events: it hears what is emitted through the
// real seam, whichever op, stops hearing at once when it leaves, and one that
// throws never reaches the loop.
import { afterEach, describe, expect, it } from "vitest";
import { emit } from "./event-emitter.js";
import { observeRunEvents } from "./run-observer.js";

afterEach(() => observeRunEvents(null));

describe("observeRunEvents", () => {
  it("hears every op's events, and none once it left", () => {
    const heard: string[] = [];
    observeRunEvents((e) => heard.push(`${e.opId}:${e.type}`));
    emit("op_seen_a", "state_changed", { from: "queued", to: "running", reason: "t" });
    emit("op_seen_b", "tool_started", { turnIdx: 0, tool: "read" });
    observeRunEvents(null);
    emit("op_seen_a", "tool_started", { turnIdx: 0, tool: "read" });
    expect(heard).toEqual(["op_seen_a:state_changed", "op_seen_b:tool_started"]);
  });

  it("that throws does not fail the emit", () => {
    observeRunEvents(() => { throw new Error("watcher bug"); });
    expect(emit("op_seen_c", "tool_started", { turnIdx: 0, tool: "read" }).opId).toBe("op_seen_c");
  });
});
