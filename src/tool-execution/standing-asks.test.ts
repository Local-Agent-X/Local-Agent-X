// The table of what may settle each kind of reason to ask. A floor kind is
// settled by nothing but a person who was shown it: no shortcut may name one
// (the type), and none settles one (every shortcut against every kind, both
// lists read off the module, so a new row is covered the day it is added).
import { describe, expect, it } from "vitest";
import type { Cleared, FloorKind, WaivableKind } from "./standing-asks.js";
import { addAsk, ASK_KINDS, clears, EVERY_KIND, isCleared, isFloor, ownerSaidYes, profileAsk, readAskRecords, reasonsOf, ruleAskKind, SHORTCUTS, strongestConsent, type Ask, type ShortcutName } from "./standing-asks.js";
import { CONTINUE, HALT, type Halted } from "./context.js";
import type { Consent } from "../autonomy/agent-in-command.js";

const ask = (kind: Ask["kind"]): Ask => ({ kind, reason: `why ${kind}.`, buildRuns: false });
const shortcuts = Object.keys(SHORTCUTS) as ShortcutName[];
const floors = EVERY_KIND.filter(isFloor);
const waivable = EVERY_KIND.filter((kind) => !isFloor(kind));

describe("the types", () => {
  it("refuse a shortcut that names a floor kind, and a phase that says continue by itself", () => {
    // @ts-expect-error planted text is a floor: no shortcut may settle it
    const planted: WaivableKind = "planted-text";
    // @ts-expect-error money is a floor
    const money: WaivableKind = "money";
    // @ts-expect-error a secret going out is a floor
    const secret: WaivableKind = "secret-out";
    // @ts-expect-error an override is a floor
    const override: WaivableKind = "override";
    // @ts-expect-error what only a person can do is a floor
    const human: WaivableKind = "human-check";
    // @ts-expect-error the approval phase cannot answer "continue" without a Cleared
    const early: Halted | Cleared = CONTINUE;
    // @ts-expect-error and nothing outside standing-asks.ts can write one
    const forged: Cleared = {};
    const named: Record<FloorKind, unknown> = { "planted-text": planted, money, "secret-out": secret, override, "human-check": human };
    expect(Object.keys(named).sort()).toEqual([...floors].sort());
    expect([early, forged, HALT].some(isCleared)).toBe(false);
  });
});

describe("every shortcut against every kind", () => {
  for (const shortcut of shortcuts) {
    it(`${shortcut} settles the kinds it names, and never a floor`, () => {
      const names: readonly string[] = SHORTCUTS[shortcut];
      for (const kind of EVERY_KIND) {
        expect(clears([ask(kind)], shortcut) !== null, kind).toBe(names.includes(kind) && !isFloor(kind));
        // One reason it cannot settle is enough to hold the call.
        if (isFloor(kind)) for (const other of waivable) expect(clears([ask(other), ask(kind)], shortcut), `${other} + ${kind}`).toBeNull();
      }
    });
  }

  it("the floors are exactly the consents Agent in Command never answers yes", () => {
    const yes: Consent[] = ["action", "vault-secret"];
    for (const kind of EVERY_KIND) expect(isFloor(kind), kind).toBe(!yes.includes(ASK_KINDS[kind]));
    expect(floors.length).toBeGreaterThan(0);
  });

  it("holds even if a row were widened past the type", () => {
    const row = SHORTCUTS["safe-shell-command"] as unknown as string[];
    row.push("money");
    try { expect(clears([ask("money")], "safe-shell-command")).toBeNull(); } finally { row.pop(); }
  });
});

describe("a person's yes", () => {
  it("covers what the card showed, and nothing else that stands", () => {
    expect(isCleared(ownerSaidYes([ask("money"), ask("profile")], ["money", "profile"]))).toBe(true);
    expect(ownerSaidYes([ask("planted-text"), ask("profile")], ["profile"])).toBeNull();
  });
});

describe("adding a reason", () => {
  it("keeps each reason once, says a floor's first, and answers for the strongest", () => {
    const ctx: { asks?: Ask[] } = {};
    addAsk(ctx, "control-file", "This file runs commands", true);
    addAsk(ctx, "control-file", "This file runs commands");
    addAsk(ctx, "planted-text", "Planted text was read.", true);
    expect(ctx.asks).toHaveLength(2);
    expect(reasonsOf(ctx.asks)).toBe("Planted text was read. This file runs commands.");
    // Judged the owner's once, it stays the owner's; and a build never settles a floor.
    expect(ctx.asks!.map((a) => a.buildRuns)).toEqual([false, false]);
    expect(strongestConsent(ctx.asks!)).toBe("exposed");
  });

  it("maps every consent a rule's card can name to a kind of the same consent", () => {
    for (const consent of ["action", "vault-secret", "secret", "money", "override", "exposed"] as Consent[]) expect(ASK_KINDS[ruleAskKind(consent)]).toBe(consent);
    expect(profileAsk("money")).toMatchObject({ kind: "money", buildRuns: false });
    expect(profileAsk("shell")).toMatchObject({ kind: "profile", risk: "shell", buildRuns: true });
  });
});

describe("a saved ask", () => {
  it("reads back, and anything it cannot read makes the whole record unknown", () => {
    expect(readAskRecords([{ kind: "profile", risk: "shell" }, { kind: "first-contact" }])).toEqual([{ kind: "profile", risk: "shell" }, { kind: "first-contact" }]);
    for (const bad of [undefined, null, [], "profile", {}, [null], [{}], [{ kind: "profile" }], [{ kind: "profile", risk: "someday" }], [{ kind: "toString" }],
      [{ kind: "first-contact" }, { kind: "a kind from a later version" }]]) expect(readAskRecords(bad), JSON.stringify(bad)).toBeNull();
  });
});
