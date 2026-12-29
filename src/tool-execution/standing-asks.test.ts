// The table of what may settle each kind of reason to ask. A floor kind is
// settled by nothing but a person who was shown it: no shortcut may name one
// (the type), and none settles one (every shortcut against every kind, both
// lists read off the module, so a new row is covered the day it is added).
import { describe, expect, it } from "vitest";
import type { Cleared } from "./standing-asks.js";
import type { FloorKind, OwnerYes, WaivableKind } from "./owner-yes.js";
import { addAsk, clears, deleteCardSettles, isCleared, ownerSaidYes, profileAsk, readAskRecords, reasonsOf, ruleAskKind, SHORTCUTS, strongestConsent, type Ask, type ShortcutName } from "./standing-asks.js";
import { ASK_KINDS, EVERY_KIND, FLOOR_LINES, floorLinesOf, isFloor, yesCovers, yesForCall, yesTo } from "./owner-yes.js";
import { CONTINUE, HALT, type Halted } from "./context.js";
import type { Consent } from "../autonomy/agent-in-command.js";
import { createRetryCallSnapshot } from "./retry-call.js";
import type { ToolDefinition } from "../types.js";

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
    // @ts-expect-error a second order is money
    const repeat: WaivableKind = "repeat-order";
    // @ts-expect-error an override is a floor
    const override: WaivableKind = "override";
    // @ts-expect-error what only a person can do is a floor
    const human: WaivableKind = "human-check";
    // @ts-expect-error a press no one could check is a floor
    const unchecked: WaivableKind = "app-outdated";
    // @ts-expect-error an outside call after a leak is a floor
    const leaked: WaivableKind = "leak-restriction";
    // @ts-expect-error the approval phase cannot answer "continue" without a Cleared
    const early: Halted | Cleared = CONTINUE;
    // @ts-expect-error and nothing outside standing-asks.ts can write one
    const forged: Cleared = {};
    // @ts-expect-error a person's yes is not built from the list of what stands
    const listed: OwnerYes = { id: "g", call: "t", asks: [ask("money")] };
    // @ts-expect-error nor is one handed over as kinds
    const kinds = () => ownerSaidYes([ask("money")], ["money"], "t");
    expect([yesCovers(listed, [], "t"), kinds()]).toEqual([false, null]);
    const named: Record<FloorKind, unknown> = { "planted-text": planted, money, "repeat-order": repeat, "secret-out": secret, override, "human-check": human, "app-outdated": unchecked, "leak-restriction": leaked };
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
  const everyLine = Object.values(FLOOR_LINES).join(" ");
  const said = (kinds: Ask["kind"][], shown = everyLine) => yesTo({ id: "g", call: "t", asks: kinds.map(ask) }, shown);

  it("covers what it was given to, for that call, and nothing else that stands", () => {
    for (const kind of EVERY_KIND) {
      expect(isCleared(ownerSaidYes([ask(kind)], said([kind]), "t")), kind).toBe(true);
      expect(ownerSaidYes([ask(kind)], said([kind]), "another call"), kind).toBeNull();
      expect(ownerSaidYes([ask(kind)], null, "t"), kind).toBeNull();
      for (const other of EVERY_KIND) if (other !== kind) expect(ownerSaidYes([ask(kind), ask(other)], said([kind]), "t"), `${kind} for ${other}`).toBeNull();
    }
  });

  it("covers a floor only when its own sentence was in what the person was shown", () => {
    for (const floor of floors) {
      const shown = floors.filter((other) => other !== floor).map((other) => FLOOR_LINES[other]).join(" ");
      const given = said([...floors], shown);
      expect(ownerSaidYes([ask(floor)], given, "t"), floor).toBeNull();
      expect(floors.filter((other) => yesCovers(given, [ask(other)], "t"))).toEqual(floors.filter((other) => other !== floor));
      expect(floorLinesOf([ask(floor), ask("profile"), ask(floor)])).toEqual([FLOOR_LINES[floor]]);
    }
    expect(new Set(Object.values(FLOOR_LINES)).size).toBe(floors.length);
  });

  it("is only what this module made: a copy, a model's object and a widened list are not one", () => {
    const given = said(["profile"]);
    for (const other of [{ ...given }, JSON.parse(JSON.stringify(given)), "grant-1", 3, null, undefined]) expect(yesCovers(other, [], "t")).toBe(false);
    expect(() => { (given as { asks: unknown }).asks = [ask("money")]; }).toThrow();
    expect(yesCovers(yesForCall({ ...said(["money"]) } as OwnerYes, "t"), [ask("money")], "t")).toBe(false);
    expect(yesCovers(yesForCall(said(["money"]), "t2"), [ask("money")], "t2")).toBe(true);
  });

  it("rides the copy of its arguments a tool is handed, unchangeable there", () => {
    const args = createRetryCallSnapshot({ name: "browser" } as ToolDefinition, { _userGrant: said(["money"]) }).freshArgs();
    (args._userGrant as { asks: unknown[] }).asks = [ask("secret-out")];
    expect(yesCovers(args._userGrant, [ask("money")], "t")).toBe(true);
    expect(yesCovers(args._userGrant, [ask("secret-out")], "t")).toBe(false);
  });

  it("to one risk of the profile's is not one to another", () => {
    const given = yesTo({ id: "g", call: "t", asks: [profileAsk("shell")] }, "");
    expect(yesCovers(given, [profileAsk("shell")], "t")).toBe(true);
    expect(yesCovers(given, [profileAsk("publish")], "t")).toBe(false);
  });

  it("to the turn's delete card settles the delete's own reasons, and only the floors it showed", () => {
    for (const kind of EVERY_KIND) expect(deleteCardSettles([ask(kind)], said(["irreversible"]), "t") !== null, kind).toBe(!isFloor(kind));
    expect(isCleared(deleteCardSettles([ask("planted-text"), ask("profile")], said(["irreversible", "planted-text"]), "t"))).toBe(true);
    expect(deleteCardSettles([ask("planted-text"), ask("money")], said(["irreversible", "planted-text"]), "t")).toBeNull();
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
