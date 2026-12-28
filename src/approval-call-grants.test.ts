// The user's yes to one exact call, given from the inbox, is single-use, keyed
// to that call in that session, and answers any card raised for it, alwaysAsk
// included.
import { describe, expect, it, vi } from "vitest";
import { CallGrants } from "./approval-call-grants.js";
import { getApprovalManager } from "./approval-manager.js";
import { ownerYes } from "./tool-execution/owner-yes.test-helper.js";
import { yesCovers } from "./tool-execution/owner-yes.js";

describe("CallGrants", () => {
  it("is taken once, for exactly that call in that session, whatever internal args the dispatcher added", () => {
    const grants = new CallGrants();
    grants.grant("s1", "bash", { command: "npm publish" }, ownerYes(["profile"]));
    expect(grants.take("s2", "bash", { command: "npm publish" }, "t1")).toBeNull();
    expect(grants.take("s1", "bash", { command: "npm publish --tag next" }, "t1")).toBeNull();
    expect(grants.take("s1", "bash", { command: "npm publish", _sessionId: "s1" }, "t1")).toMatchObject({ id: "grant-1", call: "t1", asks: [{ kind: "profile" }] });
    expect(grants.take("s1", "bash", { command: "npm publish" }, "t1")).toBeNull();
  });

  it("is not taken for a reason it was not given to, and stays for the gate it was given to", () => {
    const grants = new CallGrants();
    grants.grant("s1", "browser", { action: "click" }, ownerYes(["planted-text"]));
    expect(grants.take("s1", "browser", { action: "click" }, "t1", [{ kind: "money" }])).toBeNull();
    expect(yesCovers(grants.take("s1", "browser", { action: "click" }, "t1", [{ kind: "planted-text" }]), [{ kind: "planted-text" }], "t1")).toBe(true);
  });

  it("revoke drops an unconsumed grant", () => {
    const grants = new CallGrants();
    grants.grant("s1", "write", { path: "a.md", content: "x" }, ownerYes(["profile"]));
    grants.revoke("grant-1");
    expect(grants.size()).toBe(0);
    expect(grants.take("s1", "write", { path: "a.md", content: "x" }, "t1")).toBeNull();
  });
});

describe("ApprovalManager with a one-shot grant", () => {
  it("answers the first card for that exact call, even an alwaysAsk one, without showing it; the next one asks", async () => {
    const mgr = getApprovalManager();
    const emit = vi.fn();
    const ask = { toolName: "bash", toolCallId: "t1", sessionId: "grant-s1", context: "", args: { command: "rm -rf build" }, alwaysAsk: true, asks: [{ kind: "irreversible" as const }], emit };
    mgr.callGrants.grant("grant-s1", "bash", { command: "rm -rf build" }, ownerYes(["irreversible"]));
    expect(await mgr.requestApprovalDetailed(ask)).toMatchObject({ approved: true, grantId: "grant-1", yes: { call: "t1" } });
    expect(emit).not.toHaveBeenCalled();

    const second = mgr.requestApprovalDetailed({ ...ask, toolCallId: "t2" });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "approval_requested" }));
    mgr.clearSession("grant-s1");
    expect(await second).toMatchObject({ approved: false });
  });
});
