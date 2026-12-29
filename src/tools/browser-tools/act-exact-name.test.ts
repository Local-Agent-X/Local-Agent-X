// An instruction that gives a control its whole name presses that control, though
// the name has words an instruction is made of ("Select all", "Choose file") or the
// page draws something beside it, and wherever the others that have a part of it stand.
import { describe, expect, it } from "vitest";
import type { BrowserBackend } from "../../browser/backend.js";
import type { DurableRef } from "../../browser/observation-types.js";
import { handleAct } from "./act.js";

const button = (id: number, name: string, extra: Partial<DurableRef> = {}): DurableRef => ({
  id, role: "button", name, signature: name, tag: "BUTTON", type: "", xpath: "", inViewport: true, lastSeen: 1, rect: { x: 0, y: 0, width: 10, height: 10 }, ...extra,
});

async function act(text: string, refs: DurableRef[]): Promise<{ pressed: string[]; said: string }> {
  const pressed: string[] = [];
  const manager = {
    getCurrentUrl: () => "https://example.com", observe: async () => ({ currentRefs: refs }),
    clickByRef: async (id: number) => { pressed.push(refs.find((r) => r.id === id)!.name); return { ok: true, text: "clicked" }; },
    clickByText: async (words: string) => { pressed.push(`the words ${words}`); return { ok: true, text: "clicked" }; },
  } as unknown as BrowserBackend;
  return { said: String((await handleAct(manager, { text })).content), pressed };
}
const both = (one: string, other: string) => [[button(1, one), button(2, other)], [button(1, other), button(2, one)]];

describe("an instruction presses the control it gives the whole name of", () => {
  it.each([
    ["click Select all", "Select all", "Deselect all"], ["click Open settings", "Open settings", "Account settings"], ["click Choose file", "Choose file", "Remove file"],
    ["click Turn on notifications", "Turn on notifications", "Turn off notifications"], ["click Link account", "Link account", "Delete account"], ["click Submit order", "Submit order", "Order history"],
    ["click the Select all button", "Select all", "Deselect all"], ["click on Select all", "Select all", "Deselect all"], ['press "Open settings"', "Open settings", "Settings"], ["click Copy link", "Copy link", "Copy text"],
    ["click next", "Next →", "What happens next"], ["click checkout", "Checkout (2)", "Continue to checkout"], ["click the inbox link", "● Inbox (3)", "Inbox rules"],
  ])("%s: %j, not %j, in either order", async (text, name, other) => {
    for (const refs of both(name, other)) expect((await act(text, refs)).pressed).toEqual([name]);
  });

  it("and the one named exactly before one with something beside it", async () => {
    for (const refs of both("Next", "Next →")) expect((await act("click next", refs)).pressed).toEqual(["Next"]);
  });

  it("but none of two that have something else beside the name", async () => {
    for (const refs of both("Cart (1)", "Cart (2)")) {
      const { pressed, said } = await act("click cart", refs);
      expect(pressed).toEqual([]);
      expect(said).toContain('"Cart (1)"');
    }
  });

  it("nor another when that one cannot be pressed", async () => {
    const { pressed, said } = await act("click Select all", [button(1, "Deselect all"), button(2, "Select all", { unusable: "it is off" })]);
    expect(pressed).toEqual([]);
    expect(said).toContain("cannot be pressed: it is off");
  });

  it("a button's own name is not shortened: it takes all its words", async () => {
    for (const refs of both("Open the file", "Remove file")) expect((await act("click file", refs)).pressed).toEqual([]);
  });
});

it("names ten of many that have the words, and says how many more there are", async () => {
  const { pressed, said } = await act("click invoice", Array.from({ length: 14 }, (_, i) => button(i + 1, `Open invoice ${i + 1}`)));
  expect(pressed).toEqual([]);
  expect(said).toContain('[10] "Open invoice 10", and 4 more.');
  expect(said).not.toContain("Open invoice 11");
});
