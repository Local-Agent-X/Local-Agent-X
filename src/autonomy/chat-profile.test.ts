// A chat's own permission setting holds for that chat's own turns and the
// workers they start, and for nothing else that runs: every profile, every kind
// of action, every origin of a turn, with and without the choice.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getActiveProfile, getRiskDecision } from "../approval-decision.js";
import { getApprovalManager } from "../approval-manager.js";
import { commandedTurn, inCommand } from "./agent-in-command.js";
import { _resetChatProfilesForTest, chatChoiceOf, choicesUnreadable, forgetChatChoice, holdToOrigin, linkChatWorker, looserThereRefusal, mayChoose, resetChatChoices, setChatChoice, startWithoutLooserChoice, unlinkChatWorker } from "./chat-profile.js";
import { AGENT_IN_COMMAND, clearSessionProfile, saveProfileName, setSessionProfile, type SettingsProfileName } from "./profile-store.js";
import { AGENT_IN_COMMAND_PROFILE, compareProfiles, decide, getProfile, looserAnywhere, PROFILE_NAMES, profileWithinBoth, risksSetFree, tighterProfile, type Profile, type ProfileName } from "./profiles.js";
import type { ToolRisk } from "./risk.js";
import { delegationFrom } from "../ops/delegation.js";
import { writeOp } from "../ops/op-store.js";
import { OP_TYPE } from "../ops/op-types.js";
import { trackOpForSession } from "../ops/session-bridge.js";
import type { Op } from "../ops/types.js";
import type { CallContext } from "../tool-execution/context.js";
import { _setAgentBindingsForTest, agentBindings, setBoundAgentSource, type BoundAgentFreedoms } from "../session/agent-binding.js";
import { getMessagingChannelDefinition, linkedSessionId, messagingChannelIds } from "../session/channel-registry.js";
import { processLocalStateOf } from "../session/process-local-state.js";
import { CHOICES_UNREADABLE } from "./asking-rules-text.js";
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
  "a delegated worker on the Claude CLI": { rule: "its choice", call: () => {
    turn(CHAT, OWNER_TURN);
    const id = op({ parentOpId: op({ sessionId: CHAT }) });
    linkChatWorker(id, CHAT);
    return { sessionId: id, callContext: "api" };
  } },
  "a spawned agent on the Claude CLI": { rule: "its choice", call: () => {
    turn(CHAT, OWNER_TURN);
    const session = `agent-cli-${++n}`;
    linkChatWorker(session, CHAT);
    trackOpForSession(op({ type: OP_TYPE.agentSpawn }), session);
    return { sessionId: session, callContext: "api" };
  } },
  "a worker on the Claude CLI someone else since gave words to": { rule: "only tighter", call: () => {
    turn(CHAT, OWNER_TURN);
    const id = op({ startedBy: { who: "other", by: "Sam" } });
    linkChatWorker(id, CHAT);
    return { sessionId: id, callContext: "api" };
  } },
  "a worker on the Claude CLI whose op is not known": { rule: "only tighter", call: () => { turn(CHAT, OWNER_TURN); linkChatWorker("agent-unknown", CHAT); return { sessionId: "agent-unknown", callContext: "api" }; } },
  "a build's loop started by a worker": { rule: "only tighter", call: () => {
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-starts-build", CHAT);
    linkChatWorker("agent-built", "agent-starts-build", true);
    return { sessionId: "agent-built", operationId: op(), callContext: "delegated" };
  } },
  "a worker found again after a restart, on the Claude CLI": { rule: "only tighter", call: () => ({ sessionId: op({ parentOpId: op({ sessionId: CHAT }) }), callContext: "api" }) },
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

  it("a chat held over a messaging channel has none, and one saved for it is not read", () => {
    const ids = [...messagingChannelIds().flatMap((id) => [`${getMessagingChannelDefinition(id).sessionPrefix}15555550123`, `${id}:15555550123`]), linkedSessionId("sam")];
    writeFileSync(choicesFile(), JSON.stringify({ choices: Object.fromEntries(ids.map((id) => [id, "Safe"])) }));
    for (const id of ids) {
      expect(mayChoose(id), id).toBe(false);
      expect(() => setChatChoice(id, "Safe"), id).toThrow();
      turn(id, OWNER_TURN, "whatsapp");
      expect([chatChoiceOf(id), profileOf({ sessionId: id, callContext: "local" }).name], id).toEqual([undefined, "Power"]);
    }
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

  it("of the app's setting leaves a chat's own looser choice alone, and holds at once in a chat with none", () => {
    saveProfileName("Autonomous");
    setChatChoice(CHAT, "Autonomous");
    for (const id of [CHAT, "chat-follows"]) { turn(id, OWNER_TURN); linkChatWorker(`agent-of-${id}`, id); }
    const names = () => [CHAT, "chat-follows"].flatMap((id) => [
      profileOf({ sessionId: id, callContext: "local" }).name,
      profileOf({ sessionId: `agent-of-${id}`, operationId: op(), callContext: "delegated" }).name,
    ]);
    expect(names()).toEqual(["Autonomous", "Autonomous", "Autonomous", "Autonomous"]);
    for (const app of ["Power", "Normal", "Safe"] as const) {
      saveProfileName(app);
      expect(names(), app).toEqual(["Autonomous", "Autonomous", app, app]);
      expect(chatChoiceOf(CHAT), app).toBe("Autonomous");
    }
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
  });

  it("in a file that can't be read, nothing writes over the others: each chat stays strict until the user starts them over", () => {
    const broken = '{"choices":{"chat-strict":"Safe","chat-b":"Nor';
    writeFileSync(choicesFile(), broken);
    _resetChatProfilesForTest();
    turn("chat-strict", OWNER_TURN);
    const stillHeld = (after: string) => {
      expect(readFileSync(choicesFile(), "utf-8"), after).toBe(broken);
      _resetChatProfilesForTest();
      expect([choicesUnreadable(), profileOf({ sessionId: "chat-strict", callContext: "local" }).name], after).toEqual([true, "Safe"]);
    };
    for (const profile of ["Autonomous", "Normal", null] as const) expect(() => setChatChoice("chat-strict", profile)).toThrow("can't be read");
    stillHeld("picked");
    forgetChatChoice("chat-gone");
    stillHeld("erased");
    for (const kind of ["goes on", "linked chat"] as const) passOnLimits("chat-strict", `chat-new-${kind.length}`, kind);
    stillHeld("forked");
    startWithoutLooserChoice("chat-strict");
    stillHeld("started over under the same id");
    resetChatChoices();
    expect([choicesUnreadable(), chatChoiceOf("chat-strict")]).toEqual([false, undefined]);
    const kept = readdirSync(dir).filter((name) => name.startsWith("session-permission-choices.json.unreadable-"));
    expect(kept.map((name) => readFileSync(join(dir, name), "utf-8"))).toEqual([broken]);
  });

  it("says of each kind of chat what is so of it", () => {
    writeFileSync(choicesFile(), "{");
    _resetChatProfilesForTest();
    const messaging = `${getMessagingChannelDefinition(messagingChannelIds()[0]).sessionPrefix}15555550123`;
    turn(CHAT, OWNER_TURN);
    turn(messaging, OWNER_TURN, "whatsapp");
    expect([CHAT, messaging].map((sessionId) => profileOf({ sessionId, callContext: "local" }).name)).toEqual(["Safe", "Power"]);
    expect(CHOICES_UNREADABLE).toContain("each of them is held to Safe");
    expect(CHOICES_UNREADABLE).toContain("Chats on a messaging channel, scheduled jobs and personal agents never had one here and go on as before");
    expect(CHOICES_UNREADABLE).not.toContain("every chat");
  });

  it("starting over does nothing to a file that can be read", () => {
    setChatChoice(CHAT, "Safe");
    resetChatChoices();
    expect(chatChoiceOf(CHAT)).toBe("Safe");
  });
});

describe("two settings side by side", () => {
  it("the five are in order, and each is the other way round from the other side", () => {
    PROFILE_NAMES.forEach((one, i) => PROFILE_NAMES.forEach((other, j) => {
      expect(compareProfiles(getProfile(one), getProfile(other)), `${one} to ${other}`).toBe(i === j ? "same" : i < j ? "stricter" : "looser");
    }));
  });

  it("Agent in Command is looser than each that asks about payments too, and not to be ranked beside Autonomous", () => {
    for (const name of PROFILE_NAMES) {
      const beside = name === "Autonomous";
      expect(compareProfiles(AGENT_IN_COMMAND_PROFILE, getProfile(name)), name).toBe(beside ? "different" : "looser");
      expect(compareProfiles(getProfile(name), AGENT_IN_COMMAND_PROFILE), name).toBe(beside ? "different" : "stricter");
    }
    expect(compareProfiles(AGENT_IN_COMMAND_PROFILE, AGENT_IN_COMMAND_PROFILE)).toBe("same");
  });

  it("what holds within both is looser than neither", () => {
    const all = [...PROFILE_NAMES.map(getProfile), AGENT_IN_COMMAND_PROFILE];
    for (const one of all) for (const other of all) for (const side of [one, other]) expect(looserAnywhere(getProfile(profileWithinBoth(one, other)), side), `${one.name}, ${other.name}`).toBe(false);
    expect(profileWithinBoth(AGENT_IN_COMMAND_PROFILE, getProfile("Autonomous"))).toBe("Power");
  });
});

describe("work handed to another chat", () => {
  const app = (name: SettingsProfileName) => { saveProfileName("Developer"); saveProfileName(name, true); };
  const own = (name: SettingsProfileName) => (name === AGENT_IN_COMMAND ? AGENT_IN_COMMAND_PROFILE : getProfile(name));

  it("never runs looser there than where it came from, whatever either was set to, or not set to", () => {
    for (const setting of SETTINGS) {
      app(setting);
      for (const from of [null, ...PROFILE_NAMES]) for (const to of [null, ...PROFILE_NAMES]) {
        setChatChoice(CHAT, from);
        setChatChoice("chat-there", to);
        turn(CHAT, OWNER_TURN);
        const loosens = looserAnywhere(own(to ?? setting), own(from ?? setting));
        const what = `app ${setting}, from ${from}, to ${to}`;
        expect(handOverRefusal(CHAT, "chat-there") !== undefined, what).toBe(loosens);
        expect(looserThereRefusal(CHAT, "chat-there") !== undefined, what).toBe(loosens);
        holdToOrigin("chat-there", CHAT);
        turn("chat-there", APP_TURN);
        expect(looserAnywhere(profileOf({ sessionId: "chat-there", callContext: "local" }), own(from ?? setting)), what).toBe(false);
        if (!loosens) expect(chatChoiceOf("chat-there"), what).toBe(to ?? undefined);
      }
    }
  });

  it("counts for the work a worker does, and for a worker it is handed to", () => {
    app("Normal");
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-here", CHAT);
    setChatChoice("chat-there", "Autonomous");
    turn("chat-there", OWNER_TURN);
    linkChatWorker("agent-there", "chat-there");
    trackOpForSession(op({ type: OP_TYPE.agentSpawn }), "agent-there");
    for (const from of [CHAT, "agent-here"]) for (const to of ["chat-there", "agent-there"]) expect(looserThereRefusal(from, to), `${from} to ${to}`).toContain("without asking");
    expect(looserThereRefusal("chat-there", "agent-there")).toBeUndefined();
    expect(looserThereRefusal("agent-there", "chat-there")).toBeUndefined();
    expect(looserThereRefusal("chat-there", "agent-here")).toBeUndefined();
  });

  it("from a turn the choice is not for is measured by the app's setting, as that turn is", () => {
    app("Normal");
    setChatChoice(CHAT, "Autonomous");
    setChatChoice("chat-there", "Autonomous");
    turn(CHAT, OWNER_TURN, "whatsapp");
    expect(handOverRefusal(CHAT, "chat-there")).toBeDefined();
    turn(CHAT, OWNER_TURN);
    expect(handOverRefusal(CHAT, "chat-there")).toBeUndefined();
  });

  it("from a job is measured by the job's own profile, and into one too", () => {
    app("Power");
    setChatChoice("chat-there", "Autonomous");
    turn("chat-there", OWNER_TURN);
    linkChatWorker("agent-there", "chat-there");
    trackOpForSession(op({ type: OP_TYPE.agentSpawn }), "agent-there");
    const job = "cron-tight-1", worker = "agent-of-job";
    setSessionProfile(job, "Safe", "tight");
    setSessionProfile(worker, "Safe", "tight");
    linkChatWorker(worker, job);
    try {
      // No choice bears on these: as before there were any.
      expect(looserThereRefusal(job, "chat-follows")).toBeUndefined();
      holdToOrigin("chat-follows", job);
      expect(chatChoiceOf("chat-follows")).toBeUndefined();
      for (const from of [job, worker]) for (const to of ["chat-there", "agent-there"]) expect(looserThereRefusal(from, to), `${from} to ${to}`).toContain("without asking");
      expect(looserThereRefusal(job, worker)).toBeUndefined();
      expect(looserThereRefusal("chat-there", job)).toBeUndefined();
      setSessionProfile(job, "Autonomous", "tight");
      expect(looserThereRefusal("chat-follows", job)).toBeUndefined(); // no choice bears on it: as before there were any
      setChatChoice(CHAT, "Normal");
      turn(CHAT, OWNER_TURN);
      expect(looserThereRefusal(CHAT, job)).toContain("without asking");
      // What it leaves for no chat in particular goes by the reader's rules, as before.
      setSessionProfile(job, "Safe", "tight");
      expect(limitsWorkersTake(job)).toEqual([]);
    } finally { clearSessionProfile(job); clearSessionProfile(worker); }
  });

  it("to and from a personal agent is measured by what the user set it free for", () => {
    app("Normal");
    let freed: BoundAgentFreedoms = { risks: [], firstContact: false, privateToPublic: false };
    setBoundAgentSource({ freedoms: () => freed, label: () => undefined } as never);
    try {
      agentBindings().set("chat-invo", "agent-invo");
      turn(CHAT, OWNER_TURN);
      expect(looserThereRefusal("chat-invo", CHAT)).toBeUndefined(); // no choice bears on it
      setChatChoice(CHAT, "Normal");
      expect(looserThereRefusal(CHAT, "chat-invo")).toBeUndefined();
      expect(looserThereRefusal("chat-invo", CHAT)).toContain("without asking");
      freed = { ...freed, risks: ["external-comms"] };
      expect(looserThereRefusal(CHAT, "chat-invo")).toContain("without asking");
      freed = { ...freed, risks: [], inCommand: true };
      saveProfileName("Power");
      expect(looserThereRefusal(CHAT, "chat-invo")).toContain("without asking");
      freed = { ...freed, inCommand: false };
      // Its own worker, which the user gave it, still takes its words.
      linkChatWorker("agent-invos-worker", "chat-invo");
      expect(looserThereRefusal("chat-invo", "agent-invos-worker")).toBeUndefined();
      expect(limitsWorkersTake("chat-invo")).not.toContain("asks you before things that would run without asking there");
    } finally { setBoundAgentSource(null); }
  });

  it("a chat's own worker found again after a restart takes its words, and a stricter chat's are still refused", () => {
    app("Power");
    setChatChoice(CHAT, "Normal");
    const found = op({ parentOpId: op({ sessionId: CHAT }) });
    _resetChatProfilesForTest();
    turn(CHAT, OWNER_TURN);
    expect(profileOf({ sessionId: found, operationId: found, callContext: "delegated" }).name).toBe("Normal");
    expect(looserThereRefusal(CHAT, found)).toBeUndefined();
    setChatChoice("chat-strict", "Safe");
    expect(looserThereRefusal("chat-strict", found)).toContain("without asking");
  });

  it("an offer made under a worker is held to what the worker runs under", () => {
    setChatChoice(CHAT, "Safe");
    turn(CHAT, OWNER_TURN);
    linkChatWorker("agent-offers", CHAT);
    passOnLimits("agent-offers", "chat-offered", "linked chat");
    expect(chatChoiceOf("chat-offered")).toBe("Safe");
  });

  it("a worker on the Claude CLI hands on as the op it runs in", () => {
    const session = `agent-cli-${++n}`;
    const id = op({ type: OP_TYPE.agentSpawn, startedBy: { who: "other", by: "Sam" } });
    trackOpForSession(id, session);
    expect(delegationFrom(session)).toMatchObject({ parentOpId: id, startedBy: { by: "Sam" } });
    trackOpForSession(op(), CHAT); // a chat's worker is not the chat
    expect(delegationFrom(CHAT).parentOpId).toBeUndefined();
  });
});

describe("what comes from the chat", () => {
  for (const kind of ["goes on", "linked chat"] as const) {
    it(`a chat that ${kind === "goes on" ? "goes on from it" : "it offers"} takes its choice along, unless that is only looser than the app's setting`, () => {
      for (const app of SETTINGS) {
        saveProfileName(app, true);
        for (const choice of PROFILE_NAMES) {
          const next = `chat-next-${++n}`;
          setChatChoice(CHAT, choice);
          turn(CHAT, OWNER_TURN);
          passOnLimits(CHAT, next, kind);
          const stands = compareProfiles(getProfile(choice), app === AGENT_IN_COMMAND ? AGENT_IN_COMMAND_PROFILE : getProfile(app));
          const held = stands === "stricter" || stands === "different" ? choice : undefined;
          expect(chatChoiceOf(next), `app ${app}, chat ${choice}`).toBe(held);
        }
      }
    });
  }

  it("work is not handed to a chat that asks less", () => {
    expect(handOverRefusal(CHAT, "chat-there")).toBeUndefined();
    setChatChoice(CHAT, "Normal");
    expect(handOverRefusal(CHAT, "chat-there")).toContain("asks you before things that would run without asking there");
    expect(limitsWorkersTake(CHAT)).toEqual([]); // a waiting note is measured by its reader (later-work-gate.test.ts)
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

  it("Autonomous under Agent in Command stays with the conversation, which goes on asking what it asked", () => {
    saveProfileName(AGENT_IN_COMMAND, true);
    setChatChoice(CHAT, "Autonomous");
    passOnLimits(CHAT, "chat-goes-on", "goes on");
    startWithoutLooserChoice(CHAT);
    for (const id of [CHAT, "chat-goes-on"]) {
      turn(id, OWNER_TURN);
      expect([chatChoiceOf(id), inCommand({ sessionId: id, callContext: "local" })], id).toEqual(["Autonomous", false]);
    }
  });
});
