// "A plain yes and nothing more" (confirm.ts spokenYes): a number or an accent
// said with the yes is something more, so the waiting step does not run on it.
import { afterEach, describe, expect, it } from "vitest";
import { spokenYes } from "./confirm.js";
import { handleInject } from "../chat-ws/inject-router.js";
import { getApprovalManager, type ApprovalOutcome } from "../approval-manager.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { resetTurnSurfaces } from "./turn-surface.js";
import { drainInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

const DRIVE = "drive-1797000000001";

afterEach(() => { resetTurnSurfaces(); _resetInjectQueues(); releaseTurn(DRIVE); getApprovalManager().denyPendingForSession(DRIVE); });

function card(): Promise<ApprovalOutcome> {
  return getApprovalManager().requestApprovalDetailed({
    toolName: "computer", toolCallId: "tc-1", sessionId: DRIVE, context: "Should I click “Buy now”?",
    args: { action: "click", control: "Buy now" }, alwaysAsk: true, asks: [{ kind: "tool-card" }], emit: () => {},
  });
}

const cp = (...points: number[]): string => String.fromCodePoint(...points);
const GRAVE = cp(0x300);
const ACUTE = cp(0x301);
const EMOJI_STYLE = cp(0xfe0f);
const TEXT_STYLE = cp(0xfe0e);

const WITH_A_NUMBER = [
  "ok 5", "yes 2", "yes, 2", "okay 10", "sure 3.", "send it 3", "5 ok", "ok5",
  `okay ${cp(0x663)}`, // Arabic-Indic three
  `yes ${cp(0x968)}`, // Devanagari two
  `ok ${cp(0xbd)}`, // one half
  `sure ${cp(0x2164)}`, // Roman numeral five
  `yes ${cp(0x2461)}`, // circled two
  `ok 2${EMOJI_STYLE}${cp(0x20e3)}`, // keycap two
];

/** A word spelled with a separate accent, which becomes a yes word once the accent is dropped. */
const WITH_A_MARK = [`ya${GRAVE}`, `sure${ACUTE}`, `ok${ACUTE}`, `okay${ACUTE}`, `${ACUTE}yes`, `yes ${ACUTE}`];

describe("a yes with something more", () => {
  it.each(WITH_A_NUMBER)("a number said with it: %s", (said) => {
    expect(spokenYes(said)).toBe(false);
  });

  it.each(WITH_A_MARK)("an accent the yes word does not have: %s", (said) => {
    expect(spokenYes(said)).toBe(false);
  });

  it.each(["ok 5", `okay ${cp(0x663)}`, `ya${GRAVE}`])("leaves the waiting step undone and reaches the turn as words: %s", async (said) => {
    getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
    const waiting = card();
    handleInject(DRIVE, said);
    expect(await waiting).toMatchObject({ approved: false, reason: "superseded" });
    expect(drainInjects(DRIVE).map((i) => i.text)).toEqual([said]);
  });
});

describe("what was already read right", () => {
  it.each([
    "send it 3 times", "ok at 3", "y\u00e0", "sur\u00e9", `ne${ACUTE}`, "n\u00e9",
    "हाँ", "नहीं", "ठीक है", "ใช่", "ไม่", "نَعَم", "لَا", "ok नहीं", "yes ไม่", "ok لَا", "да", "はい",
  ])("not a yes: %s", (said) => {
    expect(spokenYes(said)).toBe(false);
  });

  // The thumbs down is one too: symbols are not read, and speech never produces one.
  it.each([
    "ok!", "OK.", "yes, please!", "  yes   do it ", "ok 👍", "ok 👍🏽", "ok 👎", "yes ✅", "ok 👨‍👩‍👧",
    `ok ${cp(0x2764)}${EMOJI_STYLE}`, `ok ${cp(0x2714)}${TEXT_STYLE}`,
  ])("a yes beside punctuation or a symbol: %s", (said) => {
    expect(spokenYes(said)).toBe(true);
  });
});

/** spokenYes as it stood before numbers and marks counted as something more. */
const FROZEN_PHRASES = [
  "yes", "yeah", "yep", "yup", "ya", "sure", "ok", "okay", "do it", "go ahead", "go for it", "confirm", "confirmed", "correct",
  "please do", "send it", "buy it", "delete it", "yes please", "yes do it", "yes go ahead", "yes send it", "yes buy it",
  "yes delete it", "ok do it", "okay do it",
];
function frozenSpokenYes(text: string): boolean {
  return FROZEN_PHRASES.includes(text.toLowerCase().replace(/[^\p{L}\s]/gu, " ").replace(/\s+/g, " ").trim());
}

const NUMBERS = ["5", "0", cp(0x663), cp(0x968), cp(0xe53), cp(0xbd), cp(0x2164), cp(0x2461), cp(0xb2)];
const MARKS = [GRAVE, ACUTE, cp(0x64e), cp(0x93f), cp(0xe48), cp(0x20e3)];
const PLAIN = [" ", "  ", ".", ",", "!", "?", "-", "👍", "👎", "👍🏽", `${cp(0x2764)}${EMOJI_STYLE}`, "$", "no", "not", "é", "да", "はい", "لا", "at"];

/** Seeded, so a failure repeats. */
function* replies(count: number): Generator<string> {
  let seed = 20261226;
  const below = (n: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const pick = (from: string[]): string => from[below(from.length)];
  for (let i = 0; i < count; i++) {
    let said = pick(FROZEN_PHRASES);
    if (below(3) === 0) said = said.toUpperCase();
    for (let extra = below(4); extra > 0; extra--) {
      const kind = below(6);
      const piece = pick(kind === 0 ? NUMBERS : kind === 1 ? MARKS : PLAIN);
      const at = [0, said.length, below(said.length + 1)][below(3)];
      said = said.slice(0, at) + piece + said.slice(at);
    }
    yield said;
  }
}

const carriesMore = (said: string): boolean => [...NUMBERS, ...MARKS].some((piece) => said.includes(piece));

describe("against the reading before it", () => {
  const all = [...replies(20_000)];

  it("the replies cover both answers, with and without a number or a mark", () => {
    for (const more of [true, false]) {
      for (const yes of [true, false]) {
        expect(all.filter((said) => carriesMore(said) === more && frozenSpokenYes(said) === yes).length).toBeGreaterThan(500);
      }
    }
  });

  it("never hears a yes that was not one before", () => {
    expect(all.filter((said) => spokenYes(said) && !frozenSpokenYes(said))).toEqual([]);
  });

  it("answers the same for every reply with no number and no mark", () => {
    expect(all.filter((said) => !carriesMore(said) && spokenYes(said) !== frozenSpokenYes(said))).toEqual([]);
  });

  it("hears no yes in a reply with a number or a mark", () => {
    expect(all.filter((said) => carriesMore(said) && spokenYes(said))).toEqual([]);
  });
});
