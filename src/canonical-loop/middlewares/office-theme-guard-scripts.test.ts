/**
 * The look words the guard knows are English, so a message holding a letter
 * outside ASCII keeps the model's theme: the guard cannot tell whether a look
 * was asked for. A message with only ASCII letters is judged as before.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../event-emitter.js", () => ({ emit: vi.fn() }));

import { emit } from "../event-emitter.js";
import { officeThemeGuardMiddleware } from "./office-theme-guard.js";
import { makeCanonicalLoopContext } from "./ctx.test-helper.js";
import type { ToolCall } from "../contract-types.js";

const THEME = '{"colors":{"accent":"#C41E3A"}}';
const deckArgs = () => ({ action: "create", file_path: "a.pptx", slides: "[]", theme: THEME });

/** Runs the guard on one call and says what became of it. */
function run(message: string, args: ToolCall["args"], tool = "presentation"): { args: ToolCall["args"]; fires: number } {
  vi.mocked(emit).mockClear();
  const call: ToolCall = { toolCallId: "tc-1", tool, args };
  const ctx = makeCanonicalLoopContext({ op: { id: "op-otg-scripts" }, currentUserMessage: message, toolCalls: [call] });
  expect(officeThemeGuardMiddleware.afterModelCall!(ctx)).toEqual({ kind: "continue" });
  return { args: call.args, fires: vi.mocked(emit).mock.calls.length };
}

const keeps = (message: string): boolean => {
  const { args, fires } = run(message, deckArgs());
  const kept = "theme" in (args as Record<string, unknown>);
  expect(fires).toBe(kept ? 0 : 1);
  return kept;
};

beforeEach(() => vi.mocked(emit).mockClear());

const LOOK_REQUESTS: Array<[string, string]> = [
  ["Russian", "Сделай красную презентацию о продажах"],
  ["Chinese", "做一个红色的销售演示文稿"],
  ["Arabic", "أنشئ عرضًا تقديميًا أحمر عن المبيعات"],
  ["Hindi", "बिक्री पर लाल रंग की प्रस्तुति बनाओ"],
  ["Japanese", "売上について赤いプレゼンを作って"],
  ["Korean", "매출에 대한 빨간색 프레젠테이션을 만들어 줘"],
];

describe("office-theme-guard: a look asked for in another script", () => {
  it.each(LOOK_REQUESTS)("%s: the theme survives in object args and nothing is counted", (_language, message) => {
    const { args, fires } = run(message, deckArgs());
    expect(args).toEqual(deckArgs());
    expect(fires).toBe(0);
  });

  it.each(LOOK_REQUESTS)("%s: the theme survives in string args and nothing is counted", (_language, message) => {
    const { args, fires } = run(message, JSON.stringify(deckArgs()));
    expect(args).toBe(JSON.stringify(deckArgs()));
    expect(fires).toBe(0);
  });

  it("one letter outside ASCII is enough, an accented Latin one included", () => {
    expect(keeps("make a power point about the café")).toBe(true);
    expect(keeps("make a power point about Q3 продажи")).toBe(true);
  });
});

describe("office-theme-guard: what stays as it was", () => {
  it("an English message with no look word is stripped, string and object args, and counted once", () => {
    const { theme: _theme, ...rest } = deckArgs();
    const asObject = run("make a power point about Q3", deckArgs());
    expect(asObject).toEqual({ args: rest, fires: 1 });
    const asString = run("make a power point about Q3", JSON.stringify(deckArgs()));
    expect(asString).toEqual({ args: JSON.stringify(rest), fires: 1 });
  });

  it("an English look request keeps the theme", () => {
    expect(keeps("make the deck red and bold")).toBe(true);
  });

  it("a call to another tool is untouched in either script", () => {
    for (const message of ["build me an app", "Сделай приложение"]) {
      expect(run(message, { name: "x", theme: "dark" }, "build_app")).toEqual({ args: { name: "x", theme: "dark" }, fires: 0 });
    }
  });

  it("emoji, digits, punctuation and symbols outside ASCII are not letters", () => {
    for (const extra of ["🎉", "👩‍💻", "٣", "３", "—", "“Q3”", "…", "。", "€", "→", "™", "\u00a0", "\u200b"]) {
      expect(keeps(`make a power point about sales ${extra}`), JSON.stringify(extra)).toBe(false);
    }
  });
});

// The decision as it stood before other scripts were considered. Frozen: do not
// update it with the guard, it is what the guard is compared against.
const FROZEN_LOOK_REQUEST_RE =
  /\b(theme|colors?|colou?rs?|styles?|styling|styled|fonts?|typeface|brand|branding|branded|look|design|palette|aesthetic|red|blue|green|purple|violet|orange|pink|yellow|black|white|gr[ae]y|gold|silver|teal|cyan|magenta|crimson|navy|maroon|dark|light|minimal|modern|corporate|professional|playful|elegant|bold)\b/i;

describe("office-theme-guard: against the frozen earlier decision", () => {
  const ASCII_PIECES = [
    "make", "a", "deck", "about", "Q3", "sales", "red", "RED", "Colour", "colors", "gray", "grey", "bold", "infrared",
    "reddish", "brand", "brandy", "look", "outlook", "design_v2", "dark-blue", "it's", "#C41E3A", "100%", "(light)", "\n", "",
  ];
  const SYMBOLS = ["🎉", "—", "…", "٣", "€", "“", "”"];
  const LETTERS = ["é", "ß", "красный", "红色", "أحمر", "लाल", "赤い", "빨간"];

  /** Every pair of pieces, joined both with and without a space. */
  const pairs = (left: string[], right: string[]): string[] =>
    left.flatMap(a => right.flatMap(b => [`${a} ${b}`, `${a}${b}`, `${b}${a}`]));

  it("is identical for every message with only ASCII letters", () => {
    const messages = [...pairs(ASCII_PIECES, ASCII_PIECES), ...pairs(ASCII_PIECES, SYMBOLS)];
    for (let code = 0; code < 128; code++) messages.push(String.fromCharCode(code), `x${String.fromCharCode(code)}red`);
    const outcomes = new Set<boolean>();
    for (const message of messages) {
      const before = FROZEN_LOOK_REQUEST_RE.test(message);
      outcomes.add(before);
      expect(keeps(message), JSON.stringify(message)).toBe(before);
    }
    expect(outcomes.size).toBe(2);
  });

  it("only ever changes a strip into a keep", () => {
    const messages = [...pairs(ASCII_PIECES, LETTERS), ...pairs(SYMBOLS, LETTERS), ...LOOK_REQUESTS.map(([, m]) => m)];
    let changed = 0;
    for (const message of messages) {
      const before = FROZEN_LOOK_REQUEST_RE.test(message);
      const after = keeps(message);
      if (before) expect(after, JSON.stringify(message)).toBe(true);
      if (after !== before) changed++;
    }
    expect(changed).toBeGreaterThan(0);
  });
});
