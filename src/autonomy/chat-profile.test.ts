// A chat's own permission setting holds for that chat's own turns and the
// workers they start, and for nothing else that runs: every profile, every kind
// of action, every origin of a turn, with and without the choice.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getActiveProfile, getRiskDecision } from "../approval-decision.js";
import { getApprovalManager } from "../approval-manager.js";
import { commandedTurn, inCommand } from "./agent-in-command.js";
import { _resetChatProfilesForTest, chatChoiceOf, forgetChatChoice, linkChatWorker, mayChoose, setChatChoice, startWithoutLooserChoice, unlinkChatWorker } from "./chat-profile.js";
import { AGENT_IN_COMMAND, clearSessionProfile, saveProfileName, setSessionProfile, type SettingsProfileName } from "./profile-store.js";
import { AGENT_IN_COMMAND_PROFILE, compareProfiles, decide, getProfile, PROFILE_NAMES, risksSetFree, tighterProfile, type Profile, type ProfileName } from "./profiles.js";
import type { ToolRisk } from "./risk.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import type { CallContext } from "../tool-execution/context.js";
import { _setAgentBindingsForTest, agentBindings } from "../session/agent-binding.js";
import { processLocalStateOf } from "../session/process-local-state.js";
import { handOverRefusal, limitsWorkersTake, passOnLimits } from "../session/passed-on-protections.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { APP_TURN, OWNER_TURN, OWNER_TURN_HEARD, recordTurnStarter, type TurnStarter } from "../session/turn-starter.js";
import { whoAsks } from "../tool-execution/ask-reasons.js";

const RISKS = Object.keys(getProfile("Safe").rules) as ToolRisk[];
const SETTINGS: SettingsProfileName[] = [...PROFILE_NAMES, AGENT_IN_COMMAND];
const PEER: TurnStarter = { who: "other", by: "Agent X on Office PC", peerId: "peer-1" };
const SAM: TurnStarter = { who: "other", by: "a WhatsApp message from Sam" };

let dir: string;
let CHAT: string;
let n = 0;
const running: string[] = [];
const prev = process.env.LAX_DATA_DIR;
const choicesFile = () => join(dir, "session-permission-choices.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-chat-profile-"));
  process.env.LAX_DATA_DIR = dir;
  _setAgentBindingsForTest(null);
  _resetChatProfilesForTest();
  CHAT = `chat-own-${++n}`;
  saveProfileName("Power");
});
afterEach(() => {
  for (const id of running.splice(0)) releaseTurn(id);
  _resetChatProfilesForTest();
  _setAgentBindingsForTest(null);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

function turn(sessionId: string, starter: TurnStarter, bridge?: "whatsapp"): void {
  releaseTurn(sessionId);
  acquireTurn(sessionId, new AbortController());
  recordTurnStarter(sessionId, starter, bridge as never);
  running.push(sessionId);
}

function op(over: Partial<Op> = {}): string {
  const id = `op_chat_profile_${++n}`;
  writeOp({
    id, type: "freeform", task: "a piece of work", contextPack: {} as Op["contextPack"], lane: "build",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] }, ownerId: "local-user", visibility: "private",
    status: "running", createdAt: new Date().toISOString(), attemptCount: 0, ...over,
  } as Op);
  return id;
}

interface Call { sessionId: string; operationId?: string; callContext: CallContext }
const profileOf = ({ sessionId, operationId, callContext }: Call): Profile => getActiveProfile(sessionId, { operationId, callContext });
const decisions = (call: Call) => Object.fromEntries(RISKS.map((risk) => [risk, getRiskDecision(risk, call.sessionId, { operationId: call.operationId, callContext: call.callContext })]));

/** How each origin of a turn treats the choice, with the call it makes. */
const ORIGINS: Record<string, { rule: "its choice" | "only tighter" | "ignored"; call: () => Call }> = {
  "the owner's message": { rule: "its choice", call: () => { turn(CHAT, OWNER_TURN); return { sessionId: CHAT, operationId: op({ sessionId: CHAT }), callContext: "local" }; } },
  "the owner's spoken message": { rule: "its choice", call: () => { turn(CHAT, OWNER_TURN_HEARD); return { sessionId: CHAT, callContext: "local" }; } },
  "a message the app posted": { rule: "its choice", call: () => { turn(CHAT, APP_TURN); return { sessionId: CHAT, callContext: "local" }; } },
  "the owner's turn on the Claude CLI": { rule: "its choice", call: () => { turn(CHAT, OWNER_TURN); return { sessionId: CHAT, callContext: "api" }; } },
  "a worker its turn started": { rule: "its choice", call: () => {
    turn(CHAT, OWNER_TURN);
    const id = op({ parentOpId: op({ sessionId: CHAT }) });
    linkChatWorker(id, CHAT);
    releaseTurn(CHAT);
    return { sessionId: id, operationId: id, callContext: "delegated" };
  } },
  "a worker of a worker": { rule: "its choice", call: () => {
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-first", CHAT);
    releaseTurn(CHAT);
    linkChatWorker("agent-second", "agent-first");
    return { sessionId: "agent-second", operationId: op(), callContext: "delegated" };
  } },
  "a call with no turn on record": { rule: "only tighter", call: () => ({ sessionId: CHAT, callContext: "local" }) },
  "an API call with no turn on record": { rule: "only tighter", call: () => ({ sessionId: CHAT, callContext: "api" }) },
  "a build's loop": { rule: "only tighter", call: () => { turn(CHAT, OWNER_TURN); linkChatWorker("agent-build", CHAT, true); return { sessionId: "agent-build", operationId: op(), callContext: "delegated" }; } },
  "a worker found again after a restart": { rule: "only tighter", call: () => {
    const id = op({ parentOpId: op({ sessionId: CHAT }) });
    return { sessionId: id, operationId: id, callContext: "delegated" };
  } },
  "a worker someone else since gave words to": { rule: "only tighter", call: () => {
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-messaged", CHAT);
    return { sessionId: "agent-messaged", operationId: op({ startedBy: { who: "other", by: "Sam" } }), callContext: "delegated" };
  } },
  "an MCP caller's turn": { rule: "ignored", call: () => { turn(CHAT, PEER); return { sessionId: CHAT, callContext: "local" }; } },
  "an MCP caller's turn on the Claude CLI": { rule: "ignored", call: () => { turn(CHAT, PEER); return { sessionId: CHAT, callContext: "api" }; } },
  "another person on a channel": { rule: "ignored", call: () => { turn(CHAT, SAM, "whatsapp"); return { sessionId: CHAT, callContext: "local" }; } },
  "the owner over a channel": { rule: "ignored", call: () => { turn(CHAT, OWNER_TURN, "whatsapp"); return { sessionId: CHAT, callContext: "local" }; } },
  "a worker a channel's turn started": { rule: "ignored", call: () => {
    turn(CHAT, OWNER_TURN, "whatsapp");
    linkChatWorker("agent-channel", CHAT);
    turn(CHAT, OWNER_TURN); // the owner types there while it runs
    return { sessionId: "agent-channel", operationId: op(), callContext: "delegated" };
  } },
  "a scheduled job": { rule: "ignored", call: () => ({ sessionId: "cron-nightly-1", operationId: op({ sessionId: "cron-nightly-1" }), callContext: "cron" }) },
  "a job said to be of this chat": { rule: "ignored", call: () => ({ sessionId: CHAT, operationId: op(), callContext: "cron" }) },
  "another chat's turn": { rule: "ignored", call: () => { turn("chat-other", OWNER_TURN); return { sessionId: "chat-other", callContext: "local" }; } },
  "another chat's worker": { rule: "ignored", call: () => {
    turn("chat-other", OWNER_TURN);
    linkChatWorker("agent-other", "chat-other");
    return { sessionId: "agent-other", operationId: op({ parentOpId: op({ sessionId: "chat-other" }) }), callContext: "delegated" };
  } },
};

describe("whose calls a chat's choice decides", () => {
  for (const [origin, { rule, call }] of Object.entries(ORIGINS)) {
    it(`${origin}: ${rule}`, () => {
      for (const app of SETTINGS) {
        saveProfileName("Developer");
        saveProfileName(app, true);
        setChatChoice(CHAT, null);
        const asked = call();
        const before = decisions(asked);
        const rules: ProfileName = app === AGENT_IN_COMMAND ? "Developer" : app;
        for (const choice of PROFILE_NAMES) {
          setChatChoice(CHAT, choice);
          const expected = rule === "ignored" ? before
            : Object.fromEntries(RISKS.map((risk) => [risk, decide(getProfile(rule === "its choice" ? choice : tighterProfile(choice, rules)), risk)]));
          expect(decisions(asked), `app ${app}, chat ${choice}`).toEqual(expected);
          if (rule === "only tighter") expect(risksSetFree({ ...getProfile(rules), rules: before as Profile["rules"] }, profileOf(asked)), `app ${app}, chat ${choice}`).toEqual([]);
        }
      }
    });
  }

  it("a personal agent's chat keeps its own rules, and can be given no choice", () => {
    setChatChoice(CHAT, "Autonomous");
    agentBindings().set(CHAT, "agent-invo");
    turn(CHAT, OWNER_TURN);
    expect(profileOf({ sessionId: CHAT, callContext: "local" }).name).toBe("Personal agent");
    expect(() => setChatChoice(CHAT, "Autonomous")).toThrow();
    for (const id of ["cron-nightly-1", "peer-office-1", "appchat-notes-1", "../x"]) expect(mayChoose(id), id).toBe(false);
  });

  it("a job's own profile still decides for the job and its workers", () => {
    setChatChoice(CHAT, "Safe");
    setSessionProfile(CHAT, "Autonomous", "nightly");
    try { expect(profileOf({ sessionId: CHAT, callContext: "local" }).name).toBe("Autonomous"); } finally { clearSessionProfile(CHAT); }
  });

  it("takes the chat's turns out of Agent in Command, the owner's controls with it, and no other's", () => {
    saveProfileName(AGENT_IN_COMMAND, true);
    turn(CHAT, OWNER_TURN);
    turn("chat-other", OWNER_TURN);
    const local = (sessionId: string) => ({ sessionId, callContext: "local" as const });
    expect([inCommand(local(CHAT)), commandedTurn(local(CHAT))]).toEqual([true, true]);
    setChatChoice(CHAT, "Autonomous");
    expect([inCommand(local(CHAT)), commandedTurn(local(CHAT))]).toEqual([false, false]);
    expect([inCommand(local("chat-other")), commandedTurn(local("chat-other"))]).toEqual([true, true]);
  });

  it("a card says the setting is this chat's", () => {
    turn(CHAT, OWNER_TURN);
    const work = { operationId: undefined, callContext: "local" as const };
    expect(whoAsks(CHAT, work)).toBe("Your Power setting");
    setChatChoice(CHAT, "Normal");
    expect(whoAsks(CHAT, work)).toBe("Your Normal setting for this chat");
  });
});

describe("a change", () => {
  it("holds from the next call, in the chat and in a worker already running", () => {
    setChatChoice(CHAT, "Autonomous");
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-w", CHAT);
    const worker: Call = { sessionId: "agent-w", operationId: op(), callContext: "delegated" };
    const chat: Call = { sessionId: CHAT, callContext: "local" };
    expect([profileOf(chat).name, profileOf(worker).name]).toEqual(["Autonomous", "Autonomous"]);
    setChatChoice(CHAT, "Safe");
    expect([profileOf(chat).name, profileOf(worker).name]).toEqual(["Safe", "Safe"]);
    unlinkChatWorker("agent-w");
  });

  it("leaves a call that waits for approval waiting", async () => {
    turn(CHAT, OWNER_TURN);
    setChatChoice(CHAT, "Safe");
    const card: string[] = [];
    const answer = getApprovalManager().requestApproval({ sessionId: CHAT, toolName: "bash", toolCallId: "tc-1", args: { command: "echo hi" }, context: "runs a command", asks: [{ kind: "profile", risk: "shell" }], emit: (e: { type: string; approvalId?: string }) => { if (e.approvalId) card.push(e.approvalId); } } as never);
    await Promise.resolve();
    setChatChoice(CHAT, "Autonomous");
    expect(await Promise.race([answer, new Promise((r) => setTimeout(() => r("still waiting"), 30))])).toBe("still waiting");
    getApprovalManager().resolveApproval(card[0], false);
    expect(await answer).toBe(false);
  });
});

describe("a choice that can't be read", () => {
  it("is the strictest one, for an unknown name and for a broken file", () => {
    saveProfileName("Normal");
    for (const stored of ['{"choices":{"CHAT":"Wild"}}', '{"choices":{"CHAT":null}}', '{"choices":{"CHAT":"Agent in Command"}}', '{"choices":{"CHAT":"Autono', '{"choices":[]}']) {
      _resetChatProfilesForTest();
      writeFileSync(choicesFile(), stored.replace("CHAT", CHAT));
      turn(CHAT, OWNER_TURN);
      expect(chatChoiceOf(CHAT), stored).toBe("Safe");
      expect(profileOf({ sessionId: CHAT, callContext: "local" }).name, stored).toBe("Safe");
    }
    setChatChoice(CHAT, "Normal"); // choosing again mends the file
    expect(JSON.parse(readFileSync(choicesFile(), "utf-8"))).toEqual({ choices: { [CHAT]: "Normal" } });
  });
});

describe("what comes from the chat", () => {
  for (const kind of ["goes on", "linked chat"] as const) {
    it(`a chat that ${kind === "goes on" ? "goes on from it" : "it offers"} takes a stricter choice along and never a looser one`, () => {
      for (const app of SETTINGS) {
        saveProfileName(app, true);
        for (const choice of PROFILE_NAMES) {
          const next = `chat-next-${++n}`;
          setChatChoice(CHAT, choice);
          passOnLimits(CHAT, next, kind);
          const isStricter = compareProfiles(getProfile(choice), app === AGENT_IN_COMMAND ? AGENT_IN_COMMAND_PROFILE : getProfile(app)) === "stricter";
          expect(chatChoiceOf(next), `app ${app}, chat ${choice}`).toBe(isStricter ? choice : undefined);
        }
      }
    });
  }

  it("work is not handed to a chat that asks less", () => {
    expect(handOverRefusal(CHAT, "chat-there")).toBeUndefined();
    setChatChoice(CHAT, "Normal");
    expect(handOverRefusal(CHAT, "chat-there")).toContain("asks you about more than your other chats do");
    expect(limitsWorkersTake(CHAT)).toEqual(["asks you about more than your other chats do"]);
    setChatChoice("chat-there", "Safe");
    expect(handOverRefusal(CHAT, "chat-there")).toBeUndefined();
    setChatChoice(CHAT, "Autonomous");
    expect(handOverRefusal(CHAT, "chat-else")).toBeUndefined();
  });

  it("a worker stays in this process, where its link is", () => {
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-p", CHAT);
    expect(processLocalStateOf("agent-p")).toEqual([]);
    setChatChoice(CHAT, "Safe");
    expect(processLocalStateOf("agent-p")).toEqual(["its chat's permission choice"]);
  });

  it("erasing the chat forgets its choice, and sets no worker of it looser", () => {
    setChatChoice(CHAT, "Safe");
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-left", CHAT);
    forgetChatChoice(CHAT);
    expect(chatChoiceOf(CHAT)).toBeUndefined();
    expect(profileOf({ sessionId: "agent-left", operationId: op(), callContext: "delegated" }).name).toBe("Safe");
  });

  it("a chat started over under the same id keeps a stricter choice and loses a looser one", () => {
    setChatChoice(CHAT, "Autonomous");
    startWithoutLooserChoice(CHAT);
    expect(chatChoiceOf(CHAT)).toBeUndefined();
    setChatChoice(CHAT, "Normal");
    startWithoutLooserChoice(CHAT);
    expect(chatChoiceOf(CHAT)).toBe("Normal");
  });
});
