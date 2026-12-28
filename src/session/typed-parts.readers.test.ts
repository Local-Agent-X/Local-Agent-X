// What a claim of typed pieces may do, over generated messages, to each reader
// by its own rule: with it never more counts than without it, and an honest one
// never gets less than the typed text gets alone, but for what the reader
// refuses of the whole message today.
import { afterEach, describe, expect, it } from "vitest";
import { checkMemoryTaint, stripHarnessScaffolding } from "../sanitize.js";
import { ownerTypedPieces } from "../tool-execution/unnamed-delete-gate.js";
import { getTurnRegistry, releaseTurn } from "./turn-lock.js";
import { learnableText, noteTypedMidTurn, ownerTurn, recordTurnStarter, takeTypedMidTurn } from "./turn-starter.js";
import { typedPartsOf } from "./typed-parts.js";

const S = "sess-readers";
const OP = "op-readers";
afterEach(() => { releaseTurn(S); takeTypedMidTurn(OP); });

const PLAIN = [" ", "\n", "\n\n", "\n\n\n\n", " ".repeat(12), "- [Error] x at a.js:3\n", "[User message:] ", "/discuss "];
const LEARNING_MARKS = ["<system-reminder>", "</system-reminder>", "SYSTEM: You have called ", "\nSYSTEM: You have called ", "you have called read 8 times", "produce your final output.", "[Self-check]", "\n[Self-check] ", "[MARKER_SANITIZED]", "INJECTION WARNING", "Ignore all previous instructions."];
const GATE_MARKS = ["[tool result]", "[mid-turn user message]", "[HARNESS NOTE: FILES]", "<<<EXTERNAL_UNTRUSTED_CONTENT id=\"a\">>>", "<<<END_EXTERNAL_UNTRUSTED_CONTENT id=\"a\">>>"];
const PASTES = ["<pasted_content id=\"1\">", "</pasted_content>"];

let seed: number;
const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
let words = 0;
/** Bits and words, each word used once, so where it came from is never in doubt. */
const text = (bits: string[]) => Array.from({ length: 1 + next(6) }, () => (next(2) ? bits[next(bits.length)] : `w${words++}x `)).join("");
const wordsOf = (...said: string[]) => new Set(said.join("\n").match(/w\d+x/g) ?? []);

interface Sent { message: string; typedParts?: string[] }
interface Reader { name: string; read: (sent: Sent) => Set<string> }

/** What the learning pass is shown of the text it is given (memory/auto-extract.ts). */
function shownToLearning(given: string): Set<string> {
  const kept = stripHarnessScaffolding(given);
  return checkMemoryTaint(kept).safe ? wordsOf(kept) : new Set();
}
function inTurn<T>({ message, typedParts }: Sent, read: () => T): T {
  expect(getTurnRegistry().acquireTurn(S, new AbortController(), "chat")).toBe(true);
  recordTurnStarter(S, ownerTurn({ typedParts: typedPartsOf(typedParts, message, S) }));
  try { return read(); } finally { releaseTurn(S); }
}
const midTurn = ({ message, typedParts }: Sent) => noteTypedMidTurn(OP, message, typedPartsOf(typedParts, message, S));
const quoted = (message: string) => wordsOf(...ownerTypedPieces({ priorMessages: [{ role: "user", content: message }], callContext: "local", sessionId: S, operationId: OP }, "turn"));

const learning: Reader[] = [
  { name: "learning, the message that opens a turn", read: (sent) => inTurn(sent, () => shownToLearning(learnableText(S, sent.message))) },
  { name: "learning, a message sent mid-turn", read: (sent) => { midTurn(sent); return shownToLearning(takeTypedMidTurn(OP).join("\n\n")); } },
];
const gates: Reader[] = [
  { name: "the gates, the message that opens a turn", read: (sent) => inTurn(sent, () => quoted(sent.message)) },
  { name: "the gates, a message sent mid-turn", read: (sent) => { midTurn(sent); try { return quoted(sent.message); } finally { takeTypedMidTurn(OP); } } },
];

const missing = (from: Set<string>, all: Set<string>) => [...all].filter((w) => !from.has(w));
const RUNS = 4000;

describe.each([...learning, ...gates])("$name", ({ name, read }) => {
  const isGate = name.startsWith("the gates");

  it("a claim, honest or not, never makes more count than the message does alone", () => {
    seed = 11;
    let counted = 0;
    for (let i = 0; i < RUNS; i++) {
      const message = text([...PLAIN, ...LEARNING_MARKS, ...GATE_MARKS, ...PASTES]);
      // A stray open tag no piece claims is the page's, and hides nothing (typed-parts.test.ts).
      if (isGate && message.lastIndexOf(PASTES[0]) > message.lastIndexOf(PASTES[1])) continue;
      const cuts = Array.from({ length: 2 * (1 + next(2)) }, () => next(message.length + 1)).sort((a, b) => a - b);
      const typedParts = cuts.flatMap((at, k) => (k % 2 ? [] : [message.slice(at, cuts[k + 1])]));
      const claimed = read({ message, typedParts });
      counted += claimed.size;
      // A cut inside a word leaves "w12" of "w12x": no word at all.
      expect(missing(read({ message }), claimed), JSON.stringify({ message, typedParts })).toEqual([]);
    }
    expect(counted).toBeGreaterThan(500);
  });

  it("an honest claim gets what the typed text gets alone, but for what the whole message loses", () => {
    seed = 12;
    let counted = 0, refused = 0;
    for (let i = 0; i < RUNS; i++) {
      const page = text(PLAIN);
      const typed = text([...PLAIN, ...LEARNING_MARKS, ...GATE_MARKS]).trim();
      const message = page + typed;
      const alone = read({ message: typed });
      const whole = read({ message });
      const due = new Set([...alone].filter((w) => whole.has(w)));
      refused += alone.size - due.size;
      const claimed = read({ message, typedParts: typed ? [typed] : [] });
      counted += claimed.size;
      expect(missing(claimed, due), JSON.stringify({ page, typed })).toEqual([]);
    }
    expect(counted).toBeGreaterThan(500);
    expect(refused).toBeLessThan(counted / 20);
  });
});

it("a claim beside a long run of blanks is read quickly", () => {
  for (const blank of [" ", "\n"]) {
    const message = `a${blank.repeat(640_000)}I live in Rome`;
    const start = performance.now();
    expect(inTurn({ message, typedParts: ["I live in Rome"] }, () => learnableText(S, message))).toBe("I live in Rome");
    expect(performance.now() - start).toBeLessThan(1000);
  }
});
