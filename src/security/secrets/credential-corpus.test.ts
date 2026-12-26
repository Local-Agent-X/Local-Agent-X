// The catalog measured, both ways, as part of the build
// (`check:credential-corpus`). An entry that says a vendor confirms its
// structure may be wrong about no text at all, since a match of it is treated
// as a key wherever it stands; what it misses of real keys is recorded per
// format in credential-corpus.json and may only shrink. What the guesses take
// of the same text is recorded there to be looked at, and fails nothing.
//
// The same question over the names in node_modules: entropy-corpus.test.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_FREE } from "./credential-free-text.test-helper.js";
import { catalogMatches, CREDENTIAL_PATTERNS, patternEvidence, type CredentialPattern } from "./credential-patterns.js";
import { syntheticCredentials } from "./synthetic-credentials.test-helper.js";

const recorded = JSON.parse(readFileSync(new URL("./credential-corpus.json", import.meta.url), "utf8")) as { missedOf2000: Record<string, number>; guessesTook: Record<string, number> };

const isConfirmed = (evidence: string) => evidence === "exact" || evidence === "format";
/** What `pattern` finds in `text`, by whether its structure is confirmed. */
const found = (pattern: CredentialPattern, text: string) =>
  [...catalogMatches(pattern, text)].map((m) => ({ text: m[0], at: m.index, confirmed: isConfirmed(patternEvidence(pattern, m[1] || m[0])) }));

const TEXTS = Object.values(CREDENTIAL_FREE).flat();
const CONFIRMED = [...new Set(CREDENTIAL_PATTERNS.filter((p) => isConfirmed(p.evidence) || p.confirmed).map((p) => p.name))];
const TRIES = 2000;

describe("the catalog over a corpus", () => {
  it.each(CONFIRMED)("%s: its confirmed structure matches no credential-free text", (name) => {
    const alarms = CREDENTIAL_PATTERNS.filter((p) => p.name === name).flatMap((p) => TEXTS.flatMap((text) => found(p, text).filter((m) => m.confirmed).map((m) => `${m.text}  (${text})`)));
    expect(alarms).toEqual([]);
  });

  it("each of them together, in one file, matches none either", () => {
    const all = TEXTS.join("\n");
    expect(CREDENTIAL_PATTERNS.flatMap((p) => found(p, all).filter((m) => m.confirmed).map((m) => `${p.name}: ${m.text}`))).toEqual([]);
  });

  it("has a maker of keys for every confirmed structure", () => {
    expect(Object.keys(syntheticCredentials(1)).toSorted()).toEqual(CONFIRMED.toSorted());
  });

  // Every key is known for one with its whole text, or counted as missed.
  it(`the keys missed of ${TRIES} per format are the recorded ones: lower a number that shrank, never raise one`, () => {
    const makers = syntheticCredentials(20261225);
    const missed: Record<string, number> = {};
    for (const name of CONFIRMED) {
      const entries = CREDENTIAL_PATTERNS.filter((p) => p.name === name);
      let n = 0;
      for (let i = 0; i < TRIES; i++) {
        const key = makers[name]();
        if (!entries.some((p) => found(p, `key ${key} end`).some((m) => m.confirmed && m.text === key && m.at === 4))) n++;
      }
      missed[name] = n;
    }
    expect(missed).toEqual(recorded.missedOf2000);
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
