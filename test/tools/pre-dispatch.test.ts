import { describe, it, expect, vi } from "vitest";
import * as approvalModule from "../../src/approval-manager.js";
import { assertToolCallAllowed } from "../../src/tool-execution/pre-dispatch.js";

describe("the pre-dispatch chain", () => {
  it("assertToolCallAllowed throws ToolBlocked when approval is denied", async () => {
    // Direct-call assertion: with the profile gate forced to "ask" and the
    // user denying, the chain throws. Proves the approval branch wires
    // correctly independent of the active profile.
    const spy = vi.spyOn(approvalModule, "getToolDecision").mockReturnValue("ask");
    const approvalMgr = approvalModule.getApprovalManager();
    const original = approvalMgr.requestApproval.bind(approvalMgr);
    const approvalCalls: string[] = [];
    approvalMgr.requestApproval = (async (opts: { toolName: string }) => {
      approvalCalls.push(opts.toolName);
      return false;
    }) as typeof original;
    try {
      await expect(
        assertToolCallAllowed(
          { id: "tc-1", name: "write", args: { path: "/tmp/x" } },
          {
            sessionId: "s",
            callContext: "local",
            approval: { onEvent: () => {} },
          },
        ),
      ).rejects.toThrow(/User declined \(or did not confirm\) write/);
      expect(approvalCalls).toEqual(["write"]);
    } finally {
      approvalMgr.requestApproval = original;
      spy.mockRestore();
    }
  });
});

// Security switches (kill-switches, approval mode, browser mode) may be changed
// when the user asks in an interactive session, but never in an autonomous run
// where no user is present. The autonomous block is the hard guarantee;
// "only when the user asks" is enforced on the prompt side. Regression for the
// self-escalation where a blocked browser call led the agent to re-enable
// enableBrowser and proceed — that now only works in a live, user-driven chat.
describe("protected security settings gate", () => {
  it("allows a security-setting change in an interactive (local) session", async () => {
    const sessionId = "security-setting-local";
    await expect(
      assertToolCallAllowed(
        { id: "p1", name: "setting", args: { field: "enableBrowser", value: true } },
        {
          sessionId,
          callContext: "local",
          approval: {
            onEvent: (event) => {
              if (event.type === "approval_requested") {
                approvalModule.getApprovalManager().resolveApproval(event.approvalId, true, false);
              }
            },
          },
        },
      ),
    ).resolves.toBeUndefined();
    approvalModule.getApprovalManager().clearSession(sessionId);
  });

  it("denies a security-setting change in an autonomous (cron) run", async () => {
    await expect(
      assertToolCallAllowed(
        { id: "p2", name: "setting", args: { field: "enableShell", value: true } },
        { sessionId: "s", callContext: "cron" },
      ),
    ).rejects.toThrow(/cannot be widened in an automated\/background run/);
  });

  it("denies in a delegated sub-agent run too", async () => {
    await expect(
      assertToolCallAllowed(
        { id: "p3", name: "setting", args: { field: "enableHttp", value: true } },
        { sessionId: "s", callContext: "delegated" },
      ),
    ).rejects.toThrow(/user-owned setting/);
  });

  it("lets an autonomous run switch a capability off: that only narrows the agent", async () => {
    await expect(
      assertToolCallAllowed(
        { id: "p3b", name: "setting", args: { field: "enableShell", value: false } },
        { sessionId: "s", callContext: "cron" },
      ),
    ).resolves.toBeUndefined();
  });

  it("does not gate a non-security setting in an autonomous run", async () => {
    await expect(
      assertToolCallAllowed(
        { id: "p4", name: "setting", args: { field: "theme", value: "dark" } },
        { sessionId: "s", callContext: "cron" },
      ),
    ).resolves.toBeUndefined();
  });

  it("always prompts before disabling strict local-only mode, even after a remembered grant", async () => {
    const events: Array<{ type: string; approvalId?: string }> = [];
    const run = (id: string) => assertToolCallAllowed(
      { id, name: "setting", args: { field: "localOnlyMode", value: false } },
      {
        sessionId: "strict-disable",
        callContext: "local",
        approval: {
          onEvent: (event) => {
            events.push(event as { type: string; approvalId?: string });
            if (event.type === "approval_requested") {
              approvalModule.getApprovalManager().resolveApproval(event.approvalId, true, true);
            }
          },
        },
      },
    );
    await expect(run("strict-off-1")).resolves.toBeUndefined();
    await expect(run("strict-off-2")).resolves.toBeUndefined();
    expect(events.filter((event) => event.type === "approval_requested")).toHaveLength(2);
    approvalModule.getApprovalManager().clearSession("strict-disable");
  });

  // The tool pipeline passes no approval channel: the change comes back as
  // approval-required, for its approval phase to put to the user as a card.
  it("hands disabling strict local-only mode to the caller's approval phase without a channel of its own", async () => {
    const outcome = assertToolCallAllowed(
      { id: "strict-off-no-ui", name: "setting", args: { field: "localOnlyMode", value: false } },
      { sessionId: "strict-disable-no-ui", callContext: "local" },
    );
    await expect(outcome).rejects.toMatchObject({ disposition: "approval-required" });
    await expect(outcome).rejects.toThrow(/Turn off strict local-only mode/);
  });
});
