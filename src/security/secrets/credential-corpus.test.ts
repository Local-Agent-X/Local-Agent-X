// The catalog measured, both ways, as part of the build
// (`check:credential-corpus`). An entry that says a vendor confirms its
// structure may be wrong about no text at all, since a match of it is treated
// as a key wherever it stands; nor may it take what is nearly a key, made
// out of its own keys, so a bound that is loosened shows. What an entry
// misses of real keys is recorded per format in credential-corpus.json, under a
// ceiling no record can raise. What the guesses take
// of the same text is recorded there to be looked at, and fails nothing.
//
// The same question over the names in node_modules: entropy-corpus.test.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_FREE, TAKEN_FOR_KEYS } from "./credential-free-text.test-helper.js";
import { catalogMatches, CREDENTIAL_PATTERNS, patternEvidence, type CredentialPattern } from "./credential-patterns.js";
import { digitsForABody, keysOfOtherLengths, nearMissesOf, shapesOfCredentials, syntheticCredentials } from "./synthetic-credentials.test-helper.js";

const recorded = JSON.parse(readFileSync(new URL("./credential-corpus.json", import.meta.url), "utf8")) as { mostMissedOf2000: Record<string, number>; missedAtOtherLengths: Record<string, number>; refusesDigitsAlone: string[]; guessesTook: Record<string, number> };

const isConfirmed = (evidence: string) => evidence === "exact" || evidence === "format";
/** What `pattern` finds in `text`, by whether its structure is confirmed. */
const found = (pattern: CredentialPattern, text: string) =>
  [...catalogMatches(pattern, text)].map((m) => ({ text: m[0], at: m.index, confirmed: isConfirmed(patternEvidence(pattern, m[1] || m[0])) }));

const TEXTS = Object.values(CREDENTIAL_FREE).flat();
const CONFIRMED = [...new Set(CREDENTIAL_PATTERNS.filter((p) => isConfirmed(p.evidence) || p.confirmed).map((p) => p.name))];
const TRIES = 2000;
/** The most keys of 2,000 any entry may miss, whatever the record says. A key an
 *  exact entry misses may be shown. */
const CEILING = { exact: 1, confirmed: 1 };

describe("the catalog over a corpus", () => {
  it.each(CONFIRMED)("%s: its confirmed structure matches no credential-free text", (name) => {
    const alarms = CREDENTIAL_PATTERNS.filter((p) => p.name === name).flatMap((p) => TEXTS.flatMap((text) => found(p, text).filter((m) => m.confirmed).map((m) => `${m.text}  (${text})`)));
    expect(alarms).toEqual([]);
  });

  it("each of them together, in one file, matches none either", () => {
    const all = TEXTS.join("\n");
    expect(CREDENTIAL_PATTERNS.flatMap((p) => found(p, all).filter((m) => m.confirmed).map((m) => `${p.name}: ${m.text}`))).toEqual([]);
  });

  it.each(CONFIRMED)("%s: takes nothing that is only nearly its key", (name) => {
    const entries = CREDENTIAL_PATTERNS.filter((p) => p.name === name);
    const exact = entries.some((p) => p.evidence === "exact");
    const taken = nearMissesOf(name, shapesOfCredentials(11)[name], exact).filter(([, text]) => entries.some((p) => found(p, `key ${text} end`).some((m) => m.confirmed)));
    expect(taken.map(([how, text]) => `${how}: ${text}`)).toEqual([]);
  });

  // A rule beside the pattern: `isMixedHex` wants letters and digits.
  it("the entries that refuse a body of digits alone are the recorded ones", () => {
    const shapes = shapesOfCredentials(11);
    const refuses = CONFIRMED.filter((name) => {
      const text = digitsForABody(shapes[name]);
      return text !== null && !CREDENTIAL_PATTERNS.some((p) => p.name === name && found(p, `key ${text} end`).some((m) => m.confirmed));
    });
    expect(refuses).toEqual(recorded.refusesDigitsAlone);
  });

  it(`the keys of another length missed of ${TRIES} are the recorded ones: lower a number that shrank, never raise one`, () => {
    const missed = Object.fromEntries(Object.entries(keysOfOtherLengths(20261225)).map(([name, make]) => {
      const entry = CREDENTIAL_PATTERNS.find((p) => p.name === name)!;
      return [name, Array.from({ length: TRIES }, make).filter((key) => found(entry, `key ${key} end`).length === 0).length];
    }));
    expect(missed).toEqual(recorded.missedAtOtherLengths);
  });

  it("a token that claims another role, or none, is no service key", () => {
    const service = CREDENTIAL_PATTERNS.find((p) => p.name === "Supabase Service Key")!;
    const token = (claims: object) => ["{\"alg\":\"HS256\"}", JSON.stringify(claims), "a signature of some length"].map((part) => Buffer.from(part).toString("base64url")).join(".");
    expect(found(service, token({ role: "service_role" }))).toHaveLength(1);
    for (const claims of [{ role: "anon" }, { role: "authenticated" }, { sub: "service_role" }]) expect(found(service, token(claims))).toEqual([]);
  });

  it("has a maker of keys for every confirmed structure", () => {
    expect(Object.keys(syntheticCredentials(1)).toSorted()).toEqual(CONFIRMED.toSorted());
  });

  it("what an exact entry takes that is no key is written down, at the entry and as an example", () => {
    const exact = CREDENTIAL_PATTERNS.filter((p) => p.evidence === "exact");
    expect(exact.filter((p) => !p.alsoTakes).map((p) => p.name)).toEqual([]);
    // A service key's cost is a token that claims the role: any maker's is one.
    expect(Object.keys(TAKEN_FOR_KEYS).toSorted()).toEqual(exact.map((p) => p.name).filter((n) => n !== "Supabase Service Key").toSorted());
    for (const p of exact) for (const text of TAKEN_FOR_KEYS[p.name] ?? []) expect(found(p, `see ${text} here`).map((m) => m.text), p.name).toEqual([text]);
  });

  // Every key, of every shape, is known for one with its whole text, or counted
  // as missed.
  it(`the keys missed of ${TRIES} of each shape are the recorded ones: lower a number that shrank, never raise one`, () => {
    const shapes = shapesOfCredentials(20261225);
    const missed: Record<string, number> = {};
    for (const name of CONFIRMED) {
      const entries = CREDENTIAL_PATTERNS.filter((p) => p.name === name);
      const known = (key: string) => entries.some((p) => found(p, `key ${key} end`).some((m) => m.confirmed && m.text === key && m.at === 4));
      missed[name] = Math.max(...shapes[name].map((make) => Array.from({ length: TRIES }, make).filter((key) => !known(key)).length));
    }
    const exact = new Set(CREDENTIAL_PATTERNS.filter((p) => p.evidence === "exact").map((p) => p.name));
    expect(Object.entries(missed).filter(([name, n]) => n > (exact.has(name) ? CEILING.exact : CEILING.confirmed))).toEqual([]);
    expect(missed).toEqual(recorded.mostMissedOf2000);
  }, 60_000);

  it("what the guesses take of it is on record", () => {
    const taken: Record<string, number> = {};
    for (const p of CREDENTIAL_PATTERNS) {
      if (isConfirmed(p.evidence)) continue;
      const n = TEXTS.filter((text) => found(p, text).some((m) => !m.confirmed)).length;
      if (n > 0) taken[p.name] = (taken[p.name] ?? 0) + n;
    }
    if (JSON.stringify(taken) !== JSON.stringify(recorded.guessesTook)) console.info(`guesses took, of ${TEXTS.length} credential-free texts:`, taken, "recorded:", recorded.guessesTook);
  });
});
