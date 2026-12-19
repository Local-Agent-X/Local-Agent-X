import { describe, expect, it } from "vitest";
import { PERMISSIONS, cardView, dragLine, footerView } from "../public/js/mac-permissions/cards.js";

const state = (statuses: Record<string, string>, reopenNeeded = false) => ({ statuses, reopenNeeded, appName: "Local Agent X" });
const none = { accessibility: "denied", screen: "not-determined", microphone: "not-determined" };

describe("macOS permission sheet cards", () => {
  it("lists the three grants Handler mode needs", () => {
    expect(PERMISSIONS.map((p) => p.kind)).toEqual(["accessibility", "screen", "microphone"]);
  });

  it("offers Allow, then Open again with what to do, then Done once macOS reports the grant", () => {
    expect(cardView("accessibility", state(none), false)).toEqual({ done: false, button: "Allow", note: "" });
    expect(cardView("accessibility", state(none), true)).toMatchObject({ done: false, button: "Open again" });
    expect(cardView("accessibility", state({ ...none, accessibility: "granted" }), true)).toEqual({ done: true, button: "Done", note: "" });
  });

  it("says Screen Recording takes a restart once it was asked for", () => {
    expect(cardView("screen", state(none, true), true).note).toMatch(/Quit & Reopen/);
  });

  it("names a grant an administrator manages", () => {
    expect(cardView("microphone", state({ ...none, microphone: "restricted" }), false).note).toMatch(/administrator/);
  });

  it("counts until every grant is in, offers Quit & Reopen when only the restart is left, then Continue", () => {
    expect(footerView(state(none))).toEqual({ action: "none", label: "0 of 3 allowed" });
    expect(footerView(state({ accessibility: "granted", screen: "denied", microphone: "granted" }))).toEqual({ action: "none", label: "2 of 3 allowed" });
    expect(footerView(state({ accessibility: "granted", screen: "denied", microphone: "granted" }, true))).toEqual({ action: "reopen", label: "Quit & Reopen" });
    expect(footerView(state({ accessibility: "denied", screen: "denied", microphone: "granted" }, true)).action).toBe("none");
    expect(footerView(state({ accessibility: "granted", screen: "granted", microphone: "granted" }, true))).toEqual({ action: "continue", label: "Continue" });
    expect(footerView(null).action).toBe("none");
  });

  it("tells the drag panel which list the app goes in", () => {
    expect(dragLine("screen", "Local Agent X")).toBe("Drag Local Agent X into the list above to allow Screen Recording, then switch it on.");
  });
});
