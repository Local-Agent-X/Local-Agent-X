/** Which part of a turn's message memory may learn from as the owner's words. */
import { afterEach, describe, expect, it } from "vitest";
import { getTurnRegistry, releaseTurn } from "./turn-lock.js";
import {
  APP_TURN, chatRouteStarter, learnableText, OWNER_TURN, OWNER_TURN_APP_WORDS, recordTurnStarter, type TurnStarter,
} from "./turn-starter.js";

const SESSION = "sess-learnable-text";
const MESSAGE = "I am allergic to peanuts, so keep that in mind";

afterEach(() => { releaseTurn(SESSION); });

function startedBy(starter: TurnStarter): string {
  expect(getTurnRegistry().acquireTurn(SESSION, new AbortController(), "chat")).toBe(true);
  recordTurnStarter(SESSION, starter);
  return learnableText(SESSION, MESSAGE);
}

describe("learnableText", () => {
  it.each<[string, TurnStarter]>([
    ["another person on a messaging bridge", { who: "other", by: "a WhatsApp message from Sam (15555550123)" }],
    ["the agent calling its own chat route", chatRouteStarter("agent")],
    ["a peer this machine serves", { who: "other", by: "Agent X on Office PC", peerId: "office-pc" }],
  ])("is nothing when the message is from %s", (_name, starter) => {
    expect(startedBy(starter)).toBe("");
  });

  it("is the owner's message, whole", () => {
    expect(startedBy(OWNER_TURN)).toBe(MESSAGE);
  });

  it("is nothing of a message the page wrote and the owner sent with a button", () => {
    expect(startedBy(OWNER_TURN_APP_WORDS)).toBe("");
  });

  it("is only what the owner typed in a message the app posted", () => {
    expect(startedBy({ who: "app", typedText: "no peanuts" })).toBe("no peanuts");
    releaseTurn(SESSION);
    expect(startedBy(APP_TURN)).toBe("");
  });

  it("is the whole message once a stop has released the turn", () => {
    startedBy(OWNER_TURN);
    releaseTurn(SESSION);
    expect(learnableText(SESSION, MESSAGE)).toBe(MESSAGE);
  });
});
