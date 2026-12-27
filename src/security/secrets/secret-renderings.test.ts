// A known value of any length is found and hidden. Each value used to be
// compiled into one regular expression, which the engine refuses past about
// 10,000 characters; the refusal was thrown out of the log redactor and took the
// server down (2026-12-27).
import { afterEach, describe, expect, it } from "vitest";
import { heldSecretsIn, knownSecretsIn, redactKnownSecrets, registerRedactedSecretValue, unregisterRedactedSecretValue } from "./known-secrets.js";
import { renderingsOf, replaceStanding, standsIn } from "./secret-renderings.js";

const MARK = "[REDACTED_SECRET]";

/** Numbers that look random and are the same on every run. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}
const drawn = (from: string[], count: number, pick: (below: number) => number) =>
  Array.from({ length: count }, () => from[pick(from.length)]).join("");

describe("a known value of any length", () => {
  const BASE64 = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"];
  const registered: string[] = [];
  const register = (value: string) => { registered.push(value); registerRedactedSecretValue(value); };
  afterEach(() => { for (const value of registered.splice(0)) unregisterRedactedSecretValue(value); });

  it.each([1_000, 13_000, 1_000_000])("of %i characters is found and hidden, plain and JSON-escaped", (length) => {
    const value = drawn(BASE64, length - 2, seeded(length)) + "é\n";
    register(value);
    for (const rendering of renderingsOf(value)) {
      const text = `out: ${rendering} done`;
      expect(redactKnownSecrets(text) === `out: ${MARK} done`).toBe(true);
      expect(knownSecretsIn(text)).toHaveLength(1);
      expect(heldSecretsIn(text, () => true)).toHaveLength(1);
    }
  });

  it("is left alone where only its beginning stands", () => {
    const value = drawn(BASE64, 50_000, seeded(7));
    register(value);
    const text = `${value.slice(0, -1)} \\u0041`;
    expect(redactKnownSecrets(text) === text).toBe(true);
  });
});

describe("where a value stands", () => {
  /** The regular expression this replaced, for values short enough to compile. */
  function asPattern(value: string): RegExp {
    const source = (rendering: string) => rendering.replace(/\\u([0-9a-fA-F]{4})|[^]/g, (whole, digits?: string) =>
      digits
        ? "\\\\u" + digits.replace(/[a-fA-F]/g, (d) => `[${d.toLowerCase()}${d.toUpperCase()}]`)
        : whole.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(renderingsOf(value).map(source).join("|"), "g");
  }

  it("is where the old pattern matched, over texts made to nearly match", () => {
    const pick = seeded(42);
    const PIECES = ["\\", "u", "\\u", "\\u00aB", "\\u00AB", "00", "a", "A", "B", "b", "[", "<", "é", "\n", "\"", "\ud83d", "$&", "."];
    let hits = 0;
    for (let i = 0; i < 20_000; i++) {
      const value = drawn(PIECES, 1 + pick(5), pick);
      const forms = renderingsOf(value);
      const upper = forms.map((form) => form.replace(/\\u[0-9a-f]{4}/gi, (run) => "\\u" + run.slice(2).toUpperCase()));
      const text = drawn([...PIECES, ...forms, ...upper, value.slice(1), forms[0] + value.slice(0, 1)], pick(8), pick);
      const expected = text.replace(asPattern(value), () => MARK);
      if (expected !== text) hits++;
      if (replaceStanding(text, value, MARK) !== expected || standsIn(text, value) !== (expected !== text)) {
        expect({ value, text, got: replaceStanding(text, value, MARK) }).toEqual({ value, text, got: expected });
      }
    }
    expect(hits).toBeGreaterThan(5_000);
  });
});
