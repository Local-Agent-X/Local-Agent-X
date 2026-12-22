// Enforced plan mode is a ban on a session; the run a spawn starts is another
// session, which the plan-mode gate does not see. So the ban rides down with
// the op's own, through the one snapshot every spawn door takes
// (spawn-doors.test.ts): a planning chat cannot hand a worker the changes it
// may not make itself.
import { afterEach, describe, expect, it } from "vitest";
import { delegationFrom, PLAN_MODE_PHRASE } from "./delegation.js";
import { PLAN_MODE_PROHIBITIONS, setEnforcedPlanMode, setOpLedger, _resetEnforcedPlanMode, _resetOpLedgers } from "../canonical-loop/public/plan-ledger.js";

afterEach(() => { _resetEnforcedPlanMode(); _resetOpLedgers(); });

describe("what a spawned run inherits from a chat in plan mode", () => {
  it("is plan mode's ban on changing files, with where it comes from", () => {
    setEnforcedPlanMode("planning-chat", true);
    expect(delegationFrom("planning-chat").inheritedConstraints).toEqual({
      prohibitions: [...PLAN_MODE_PROHIBITIONS],
      phrases: [PLAN_MODE_PHRASE],
    });
    expect(PLAN_MODE_PROHIBITIONS).toContain("workspace-write");
  });

  it("is nothing from a chat that is not planning, and nothing more once the plan is approved", () => {
    setEnforcedPlanMode("planning-chat", true);
    expect(delegationFrom("building-chat").inheritedConstraints).toEqual({ prohibitions: [], phrases: [] });
    setEnforcedPlanMode("planning-chat", false);
    expect(delegationFrom("planning-chat").inheritedConstraints).toEqual({ prohibitions: [], phrases: [] });
  });

  it("joins the bans the user stated for the request, each once", () => {
    setEnforcedPlanMode("planning-chat", true);
    setOpLedger("op-1", { prohibitions: ["workspace-write", "egress"], obligations: [], phrases: ["don't touch the network"] });
    expect(delegationFrom("planning-chat", "op-1").inheritedConstraints).toEqual({
      prohibitions: ["workspace-write", "egress"],
      phrases: ["don't touch the network", PLAN_MODE_PHRASE],
    });
  });
});
