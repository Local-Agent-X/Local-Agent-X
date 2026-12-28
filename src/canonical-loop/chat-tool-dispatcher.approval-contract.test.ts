import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";

import { setAriRequired } from "../ari-kernel/state.js";
import { getApprovalManager } from "../approval-manager.js";
import { AGENT_IN_COMMAND, clearSessionProfile, loadProfileName, saveProfileName, setSessionProfile } from "../autonomy/profile-store.js";
import { listInbox } from "../inbox/index.js";
import { COMMAND_GRANT_PREFIX, inCommand, type Consent } from "../autonomy/agent-in-command.js";
import { ruleAskKind } from "../tool-execution/standing-asks.js";
import { OWNER_TURN, recordTurnStarter, type TurnStarter } from "../session/turn-starter.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { workspacePath as configuredWorkspacePath } from "../config.js";
import { SecurityLayer } from "../security/index.js";
import { ToolPolicy } from "../tool-policy/index.js";
import { DEFAULT_POLICY } from "../tool-policy/default-rules.js";
import type { Op } from "../ops/types.js";
import { writeOp, readOp } from "../ops/op-store.js";
import { opDir } from "../ops/event-log.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import {
  OP_EVENTS_FROM_BEGINNING,
  opEventsSince,
  opResolveApproval,
} from "./index.js";
import { makeChatToolDispatcher } from "./chat-tool-dispatcher.js";

let sequence = 0;
const sessions: string[] = [];
const opIds: string[] = [];

function uniqueId(label: string): string {
  sequence += 1;
  return `${label}-${process.pid}-${sequence}`;
}

function createOp(label: string): string {
  const id = uniqueId(label);
  const op: Op = {
    id,
    type: "chat_turn",
    task: "dispatcher approval contract",
    contextPack: {} as Op["contextPack"],
    lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] },
    ownerId: "local-user",
    visibility: "private",
    status: "running",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
  writeOp(op);
  opIds.push(id);
  return id;
}

/** A chat turn `starter` started, holding the session's slot as a real turn does. */
function startTurn(sessionId: string, starter: TurnStarter): void {
  releaseTurn(sessionId);
  acquireTurn(sessionId, new AbortController());
  recordTurnStarter(sessionId, starter);
  turns.push(sessionId);
}
const turns: string[] = [];

function pinSession(profile: Parameters<typeof setSessionProfile>[1]): string {
  const sessionId = uniqueId("dispatcher-approval-session");
  setSessionProfile(sessionId, profile);
  sessions.push(sessionId);
  return sessionId;
}

function mutationTool(executions: string[]): ToolDefinition {
  return {
    name: "write",
    description: "Deterministic mutation used to verify dispatcher gating.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        value: { type: "string" },
      },
      required: ["path", "value"],
    },
    execute: async (args) => {
      const value = String(args.value);
      executions.push(value);
      return { content: `mutation-executed:${value}`, status: "ok" };
    },
  };
}

function approvalEvents(events: ServerEvent[]): ServerEvent[] {
  return events.filter((event) =>
    event.type === "approval_requested" || event.type === "approval_resolved",
  );
}

beforeAll(() => setAriRequired(false));

afterEach(() => {
  for (const sessionId of sessions.splice(0)) {
    getApprovalManager().clearSession(sessionId);
    clearSessionProfile(sessionId);
  }
  for (const opId of opIds.splice(0)) {
    rmSync(opDir(opId), { recursive: true, force: true });
  }
});

afterAll(() => setAriRequired(true));

describe("canonical dispatcher approval contract", () => {
  it("keeps caller-started work, unrecorded chats and pinned job profiles outside Agent in Command", () => {
    const previous = loadProfileName();
    saveProfileName(AGENT_IN_COMMAND, true);
    try {
      const session = uniqueId("command-owner");
      const opId = createOp("command-owner");
      expect(inCommand({ sessionId: session, operationId: opId })).toBe(true);
      expect(inCommand({ sessionId: session, operationId: "missing-op" })).toBe(false);
      expect(inCommand({ sessionId: session })).toBe(false);
      // A chat call with no turn on record is nobody's, so never the owner's.
      expect(inCommand({ sessionId: session, operationId: opId, callContext: "local" })).toBe(false);
      startTurn(session, OWNER_TURN);
      expect(inCommand({ sessionId: session, callContext: "local" })).toBe(true);
      startTurn(session, { who: "other", by: "a bridge contact" });
      expect(inCommand({ sessionId: session, callContext: "local" })).toBe(false);
      expect(inCommand({ sessionId: pinSession("Safe"), operationId: opId })).toBe(false);
      const ownerOp = readOp(opId)!;
      writeOp({ ...ownerOp, startedBy: { who: "other", by: "test caller" } });
      expect(inCommand({ sessionId: uniqueId("command-other"), operationId: opId })).toBe(false);
      writeOp(ownerOp);
      saveProfileName("Power");
      expect(inCommand({ sessionId: uniqueId("command-power"), operationId: opId })).toBe(false);
    } finally {
      saveProfileName(previous, previous === AGENT_IN_COMMAND);
    }
  });
  it.each(["local", "delegated"] as const)("Agent in Command answers the owner's cards itself, whatever profile came before (%s)", async (callContext) => {
    const previous = loadProfileName();
    // Safe denies destructive and money and asks for writes and secrets: none of
    // that may reach the mode's own rules.
    saveProfileName("Safe");
    saveProfileName(AGENT_IN_COMMAND, true);
    try {
      const sessionId = uniqueId("agent-in-command");
      sessions.push(sessionId);
      if (callContext === "local") startTurn(sessionId, OWNER_TURN);
      const opId = createOp("op-agent-in-command");
      const executions: string[] = [];
      const events: ServerEvent[] = [];
      const inboxBefore = listInbox();
      const pendingBefore = getApprovalManager().pendingCount();
      const run = (decision: "allow" | "confirm" | "deny") => makeChatToolDispatcher({
        tools: [mutationTool(executions)],
        security: new SecurityLayer(configuredWorkspacePath(), "unrestricted"),
        toolPolicy: new ToolPolicy({
          defaultDecision: "deny",
          rules: [{ id: "command-mode-contract", tool: "write", decision, reason: "Contract policy" }],
        }),
        sessionId, callContext, opId, onEvent: (event) => events.push(event),
      }).dispatch({
        toolCallId: `tc-command-mode-${decision}`,
        tool: "write",
        args: { path: configuredWorkspacePath(`command-mode-${decision}.txt`), value: decision },
      });
      expect((await run("allow")).status).toBe("ok");
      // A policy row's "confirm" is a card: answered yes, no card shown.
      expect((await run("confirm")).status).toBe("ok");
      // A policy row's "deny" is a hard deny: it stays.
      expect((await run("deny")).status).toBe("blocked");
      const ask = (consent: Consent) => getApprovalManager().requestApprovalDetailed({
        asks: [{ kind: ruleAskKind(consent) }], callContext,
        toolName: `card.${consent}`, toolCallId: `tc-${consent}`,
        sessionId, opId, context: "A card.",
        args: {}, alwaysAsk: true, emit: (event) => events.push(event),
      });
      const action = await ask("action");
      expect(action.approved).toBe(true);
      expect(action.grantId?.startsWith(COMMAND_GRANT_PREFIX)).toBe(true);
      expect(await ask("secret")).toEqual({ approved: false, reason: "refused-in-command" });
      expect(executions).toEqual(["allow", "confirm"]);
      expect(approvalEvents(events)).toEqual([]);
      expect(getApprovalManager().pendingCount()).toBe(pendingBefore);
      expect(readOp(opId)?.canonical?.pendingApproval).toBeUndefined();
      expect(listInbox()).toEqual(inboxBefore);
      // Money and a red review's override still ask: their cards go up with
      // the mode left on.
      const asked = [ask("money"), ask("override")];
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(approvalEvents(events).map((event) => event.type)).toEqual(["approval_requested", "approval_requested"]);
      getApprovalManager().clearSession(sessionId);
      for (const card of asked) expect((await card).approved).toBe(false);
    } finally {
      saveProfileName(previous, previous === AGENT_IN_COMMAND);
    }
  });
  it("keeps an Autonomous delegated workspace mutation approval-free", async () => {
    const sessionId = pinSession("Autonomous");
    const opId = createOp("op-autonomous-write");
    const executions: string[] = [];
    const events: ServerEvent[] = [];
    const dispatcher = makeChatToolDispatcher({
      tools: [mutationTool(executions)],
      security: new SecurityLayer(configuredWorkspacePath(), "unrestricted"),
      toolPolicy: new ToolPolicy(DEFAULT_POLICY),
      sessionId,
      callContext: "delegated",
      opId,
      onEvent: (event) => events.push(event),
    });

    const result = await dispatcher.dispatch({
      toolCallId: "tc-autonomous-write",
      tool: "write",
      args: { path: configuredWorkspacePath("autonomous.txt"), value: "autonomous" },
    });

    expect(result.status).toBe("ok");
    expect(String(result.result)).toContain("mutation-executed:autonomous");
    expect(executions).toEqual(["autonomous"]);
    expect(approvalEvents(events)).toEqual([]);
    expect(events.filter((event) => event.type === "tool_end")).toHaveLength(1);
    expect(readOp(opId)?.canonical?.pendingApproval).toBeUndefined();
  });

  it("routes a policy-confirmed mutation through one durable approval and does not leak the grant", async () => {
    const sessionId = pinSession("Power");
    const opId = createOp("op-policy-confirm-write");
    const executions: string[] = [];
    const events: ServerEvent[] = [];
    const pendingSnapshots: Array<string | null> = [];
    const deliveries: Array<ReturnType<typeof opResolveApproval>> = [];
    let requestCount = 0;

    const dispatcher = makeChatToolDispatcher({
      tools: [mutationTool(executions)],
      security: new SecurityLayer(configuredWorkspacePath(), "unrestricted"),
      toolPolicy: new ToolPolicy({
        defaultDecision: "deny",
        rules: [{
          id: "confirm-contract-write",
          tool: "write",
          decision: "confirm",
          reason: "Contract mutation requires review",
        }],
      }),
      sessionId,
      callContext: "local",
      opId,
      onEvent: (event) => {
        events.push(event);
        if (event.type !== "approval_requested") return;
        requestCount += 1;
        const approve = requestCount === 1;
        queueMicrotask(() => {
          pendingSnapshots.push(
            readOp(opId)?.canonical?.pendingApproval?.approvalId ?? null,
          );
          deliveries.push(opResolveApproval(opId, event.approvalId, approve));
        });
      },
    });

    const approved = await dispatcher.dispatch({
      toolCallId: "tc-confirmed-write-1",
      tool: "write",
      args: { path: configuredWorkspacePath("approved.txt"), value: "approved" },
    });
    const rejected = await dispatcher.dispatch({
      toolCallId: "tc-confirmed-write-2",
      tool: "write",
      args: { path: configuredWorkspacePath("rejected.txt"), value: "rejected" },
    });

    expect(approved.status).toBe("ok");
    expect(String(approved.result)).toContain("mutation-executed:approved");
    expect(rejected.status).toBe("declined");
    expect(executions).toEqual(["approved"]);
    expect(requestCount).toBe(2);
    expect(pendingSnapshots).toHaveLength(2);
    expect(pendingSnapshots.every((approvalId) => approvalId !== null)).toBe(true);
    expect(deliveries).toEqual([
      { ok: true, delivery: "delivered" },
      { ok: true, delivery: "delivered" },
    ]);

    expect(events.filter((event) => event.type === "approval_requested")).toHaveLength(2);
    expect(events.filter((event) => event.type === "approval_resolved")).toHaveLength(2);
    expect(events.filter((event) => event.type === "tool_end")).toHaveLength(2);
    expect(readOp(opId)?.canonical?.pendingApproval).toBeNull();

    const durable = opEventsSince(opId, OP_EVENTS_FROM_BEGINNING);
    expect(durable.ok).toBe(true);
    if (!durable.ok) throw new Error(`unable to read durable events: ${durable.code}`);
    expect(durable.events.map((event) => event.type)).toEqual([
      "approval_requested",
      "approval_resolved",
      "approval_requested",
      "approval_resolved",
    ]);
  });
});
