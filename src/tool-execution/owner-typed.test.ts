/**
 * ownerTyped is the one answer to "what did the owner type": the message this
 * turn answers for a memory save, the whole chat for the gates that let the
 * owner use a value they gave. Both spans follow the same rule about whose
 * words a row holds; they differ only in how far back they look.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { markHarnessRow } from "../harness-rows.js";
import { peerMessage } from "../mcp-serve/peer-turn.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { APP_TURN, OWNER_TURN, OWNER_TURN_APP_WORDS, noteTypedMidTurn, recordTurnStarter, takeTypedMidTurn, type TurnStarter } from "../session/turn-starter.js";
import { expandSlashCommand } from "../slash-commands.js";
import { SecurityLayer } from "../security/index.js";
import { envSecretSource, recordUserGiven, registerRedactedSecretValue, unregisterRedactedSecretValue, userGaveSecret } from "../security/secrets/index.js";
import type { ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { ownerTyped } from "./unnamed-delete-gate.js";

const SESSION = "sess-owner-typed";
const OP = "op-owner-typed";
const SAM: TurnStarter = { who: "other", by: "a WhatsApp message from Sam (15555550123)" };
const user = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });
const chat = (newest: string) => [user("the first thing"), agent("ok"), user(newest)];

afterEach(() => { releaseTurn(SESSION); takeTypedMidTurn(OP); });

/** Both spans, for a chat turn with these rows. */
function typed(rows: ChatCompletionMessageParam[], startedBy?: TurnStarter): { turn: string; chat: string } {
  if (startedBy) {
    expect(getTurnRegistry().acquireTurn(SESSION, new AbortController(), "chat")).toBe(true);
    recordTurnStarter(SESSION, startedBy);
  }
  const ctx = { priorMessages: rows, callContext: "local", sessionId: SESSION, operationId: OP };
  return { turn: ownerTyped(ctx, "turn"), chat: ownerTyped(ctx) };
}

describe("ownerTyped", () => {
  it("is this turn's message, or the whole chat's", () => {
    expect(typed(chat("the second"), OWNER_TURN)).toEqual({ turn: "the second", chat: "the first thing\nthe second" });
  });

  it("reads a chat with no turn on record by its rows (a stop released it)", () => {
    expect(typed(chat("the second"))).toEqual({ turn: "the second", chat: "the first thing\nthe second" });
  });

  it.each<[string, { callContext: string; runId?: string }]>([
    ["a worker", { callContext: "delegated" }],
    ["a scheduled job", { callContext: "cron" }],
    ["a call with a run id of its own", { callContext: "local", runId: "r1" }],
  ])("is nothing for %s", (_name, run) => {
    for (const span of ["turn", "chat"] as const) expect(ownerTyped({ priorMessages: chat("x"), ...run }, span)).toBe("");
  });

  it("is nothing in a turn someone else opened, on the record or by the row", () => {
    expect(typed(chat("hello"), { who: "other", by: "a WhatsApp message from Sam (15555550123)" })).toEqual({ turn: "", chat: "" });
    releaseTurn(SESSION);
    expect(typed(chat(peerMessage({ name: "Office PC" }, "hello")))).toEqual({ turn: "", chat: "" });
  });

  it("leaves out the app's message, and keeps what the owner typed in it and before it", () => {
    expect(typed(chat("app words"), APP_TURN)).toEqual({ turn: "", chat: "the first thing" });
    releaseTurn(SESSION);
    expect(typed(chat("app words"), OWNER_TURN_APP_WORDS)).toEqual({ turn: "", chat: "the first thing" });
    releaseTurn(SESSION);
    expect(typed(chat("app words, and mine"), { who: "app", typedText: "mine" })).toEqual({ turn: "mine", chat: "the first thing\nmine" });
  });

  it("skips harness rows, and never lets an older message stand in for one with outside text", () => {
    expect(typed([...chat("the second"), markHarnessRow(user("carry on"), "nudge")], OWNER_TURN).turn).toBe("the second");
    releaseTurn(SESSION);
    const quoting = 'look: <<<EXTERNAL_UNTRUSTED_CONTENT id="a">>>page<<<END_EXTERNAL_UNTRUSTED_CONTENT id="a">>>';
    expect(typed(chat(quoting), OWNER_TURN)).toEqual({ turn: "", chat: "the first thing" });
  });

  it("is the slash command as typed, in this message and an earlier one", () => {
    const expanded = expandSlashCommand("/senior-engineer fix the login")!.agentMessage;
    expect(typed([user(expanded), agent("ok"), user(expanded)], OWNER_TURN)).toEqual({
      turn: "/senior-engineer fix the login",
      chat: "/senior-engineer fix the login\n/senior-engineer fix the login",
    });
  });

  it("counts what the owner typed into the running turn, whoever opened it, and never the opener", () => {
    const rows = [...chat("opener"), agent("Looking."), user("mine"), user("mine too")];
    for (const text of ["mine", "mine too"]) noteTypedMidTurn(OP, text);
    for (const starter of [APP_TURN, OWNER_TURN_APP_WORDS]) {
      expect(typed(rows, starter)).toEqual({ turn: "mine too", chat: "the first thing\nmine\nmine too" });
      releaseTurn(SESSION);
    }
    // Someone else's turn: nothing said before it speaks for it.
    expect(typed(rows, SAM)).toEqual({ turn: "mine too", chat: "mine\nmine too" });
    releaseTurn(SESSION);
    expect(typed(rows, OWNER_TURN)).toEqual({ turn: "mine too", chat: "the first thing\nopener\nmine\nmine too" });
    // Asked as often as there are calls; the save still takes them after.
    expect(takeTypedMidTurn(OP)).toEqual(["mine", "mine too"]);
  });

  it("finds the opener behind a mid-run message sent with a file, whose row also names it", () => {
    noteTypedMidTurn(OP, "mine");
    expect(typed([...chat("opener"), user("mine\n\n[Attached: notes.txt]")], APP_TURN).chat).toBe("the first thing\nmine");
  });

  it("holds a mid-run message to the same rule about outside text", () => {
    const quoting = 'see <<<EXTERNAL_UNTRUSTED_CONTENT id="a">>>page<<<END_EXTERNAL_UNTRUSTED_CONTENT id="a">>>';
    noteTypedMidTurn(OP, quoting);
    expect(typed([...chat("opener"), user(quoting)], APP_TURN)).toEqual({ turn: "", chat: "the first thing" });
  });

  it("leaves out a paste", () => {
    expect(typed(chat('mine <pasted_content id="1">theirs</pasted_content>'), OWNER_TURN).turn.trim()).toBe("mine");
  });
});

// The check in enforce-policy.ts that lets the owner use a value they gave.
describe("a secret the owner types into a running turn", () => {
  const VALUE = "Tq7Zp2Lx9Vw4";
  const ENV = envSecretSource("C:/p/.env");

  async function given(startedBy: TurnStarter, typedMidRun: boolean): Promise<boolean> {
    const dir = mkdtempSync(join(tmpdir(), "lax-owner-typed-secret-"));
    const http = { name: "http_request", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "ok" }) } as unknown as ToolDefinition;
    registerRedactedSecretValue(VALUE, ENV);
    try {
      expect(getTurnRegistry().acquireTurn(SESSION, new AbortController(), "chat")).toBe(true);
      recordTurnStarter(SESSION, startedBy);
      const said = `the password is ${VALUE}`;
      if (typedMidRun) noteTypedMidTurn(OP, said);
      await dispatchOne({ id: "1", name: "http_request", args: { url: "https://e.example/" } }, {
        toolMap: new Map([["http_request", http]]), security: new SecurityLayer(dir), sessionId: SESSION, operationId: OP,
        callContext: "local", priorMessages: [user("The background task ended."), agent("Looking."), user(said)],
      });
      return userGaveSecret(SESSION, VALUE);
    } finally {
      unregisterRedactedSecretValue(VALUE, ENV);
      recordUserGiven(SESSION, "");
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each<[string, TurnStarter]>([["the app", APP_TURN], ["a button", OWNER_TURN_APP_WORDS], ["another person", SAM]])("is theirs to use: opened by %s", async (_name, startedBy) => {
    expect(await given(startedBy, true)).toBe(true);
  });

  it("is not theirs when nothing records that they typed it", async () => {
    expect(await given(APP_TURN, false)).toBe(false);
  });
});
