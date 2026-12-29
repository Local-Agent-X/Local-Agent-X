// Every action the browser tool offers says what it presses, so a new one
// cannot press an order button the money card never heard of.
import { describe, expect, it } from "vitest";
import { BROWSER_TOOL_PARAMETERS } from "./description.js";
import { PRESSES_NOTHING, PRESSING_ACTIONS, pressTargetOf } from "./press-target.js";
import { orderButtonOf } from "./purchase-guard.js";

const ACTIONS: readonly string[] = (BROWSER_TOOL_PARAMETERS.properties.action as { enum: readonly string[] }).enum;

describe("what a browser call presses", () => {
  it.each(ACTIONS)("%s is classified, once", (action) => {
    expect([PRESSING_ACTIONS.has(action), PRESSES_NOTHING.has(action)].filter(Boolean)).toHaveLength(1);
  });

  it("classifies no action the tool does not offer", () => {
    expect([...PRESSING_ACTIONS, ...PRESSES_NOTHING].filter((a) => !ACTIONS.includes(a))).toEqual([]);
  });

  it.each([["Enter", true], ["return", true], ["Space", true], [" ", true], ["Shift+Enter", true], ["Shift+Space", true], ["Control+Enter", false], ["Alt+Space", false], ["Tab", false], ["a", false], [undefined, false]])("key %j", (key, presses) => {
    expect(pressTargetOf("press", { key }) !== null).toBe(presses);
  });

  it("a blank ref beside a selector is judged by the selector, the control the click presses", () => {
    expect(pressTargetOf("click", { ref: 0, selector: "#place-order" })).toEqual({ by: "selector", selector: "#place-order" });
    expect(pressTargetOf("click", { ref: 9, selector: "#place-order" })).toEqual({ by: "ref", ref: 9, controlOnly: false });
  });

  it("finds an English order button pressed by those keys, or by an action aimed at a field", async () => {
    const look = async () => ({ currentRefs: [{ id: 1, name: "Order notes", tag: "INPUT", type: "text", role: "textbox", ids: { id: "place-order-notes" } }, { id: 9, name: "Place your order", tag: "BUTTON", type: "submit", role: "button" }] as never });
    const orderPage = async () => ({ currentRefs: [{ id: 9, name: "Place your order" }] as never });
    expect(await orderButtonOf("press", { key: "Shift+Enter" }, orderPage)).toBe("Place your order");
    expect(await orderButtonOf("press", { key: " " }, orderPage)).toBe("Place your order");
    for (const action of ["upload", "fill", "select"]) {
      expect(await orderButtonOf(action, { ref: 9 }, look), action).toBe("Place your order");
      expect(await orderButtonOf(action, { ref: 1 }, look), action).toBeNull();
      expect(await orderButtonOf(action, { selector: "#place-order" }, look), action).toBeNull();
    }
  });
});
