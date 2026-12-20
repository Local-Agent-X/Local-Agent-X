import { afterEach, describe, expect, it } from "vitest";
import { commitQuestion, driveAsksFirst, namesACommit, spokenYes } from "./confirm.js";
import { noteMessageSurface, resetTurnSurfaces, startTurnSurface } from "./turn-surface.js";

afterEach(() => resetTurnSurfaces());

describe("which controls commit", () => {
  it("knows a send, a purchase and a delete by the name the app gives the control", () => {
    for (const name of ["Send", "Send (Ctrl+Enter)", "Buy now", "Place your order", "Proceed to checkout", "Pay", "Delete", "Empty Recycle Bin", "Delete\tDel"]) {
      expect(namesACommit(name), name).toBe(true);
    }
  });

  it("leaves everything else alone, a word inside a longer name included", () => {
    for (const name of ["Bold", "Send to back", "Delete column", "Buy more storage info", "Search", "Sent Items", ""]) {
      expect(namesACommit(name), name).toBe(false);
    }
  });
});

describe("commitQuestion", () => {
  it("asks in the model's words when it says what the step commits", () => {
    expect(commitQuestion({ action: "press", keys: ["ctrl", "enter"], commits: "Send the email to Sam." })).toBe("Should I send the email to Sam?");
  });

  it("asks about a click on a committing control by its name", () => {
    expect(commitQuestion({ action: "click", control: "Buy now" })).toBe("Should I click “Buy now”?");
    expect(commitQuestion({ action: "double_click", control: "Delete" })).toBe("Should I click “Delete”?");
  });

  it("does not ask about moving over one, or any other step", () => {
    expect(commitQuestion({ action: "move", control: "Send" })).toBeNull();
    expect(commitQuestion({ action: "click", control: "Bold" })).toBeNull();
    expect(commitQuestion({ action: "type", text: "send it" })).toBeNull();
    expect(commitQuestion({ action: "click", commits: "   " })).toBeNull();
  });
});

describe("driveAsksFirst", () => {
  const send = { action: "click", control: "Send" };

  it("asks only in a drive turn, only for computer, only while the setting is on", () => {
    expect(driveAsksFirst("drive-1", "computer", send, true)).toBe("Should I click “Send”?");
    expect(driveAsksFirst("drive-1", "computer", send, false)).toBeNull();
    expect(driveAsksFirst("chat-1", "computer", send, true)).toBeNull();
    expect(driveAsksFirst("drive-1", "voice_visual", send, true)).toBeNull();
  });

  it("a drive chat's message typed in Agent X's window is an ordinary turn", () => {
    noteMessageSurface("drive-2", "chat");
    startTurnSurface("drive-2");
    expect(driveAsksFirst("drive-2", "computer", send, true)).toBeNull();
  });
});

describe("spokenYes", () => {
  it("hears a plain yes", () => {
    for (const said of ["Yes.", "yeah", "Okay!", "go ahead", "Yes, send it.", "do it"]) expect(spokenYes(said), said).toBe(true);
  });

  it("anything more is words for the turn, not a yes", () => {
    for (const said of ["no", "yes but change the subject first", "wait", "not yet", "", "yes yes no"]) expect(spokenYes(said), said).toBe(false);
  });
});
