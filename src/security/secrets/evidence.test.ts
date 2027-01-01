import { describe, expect, it } from "vitest";
import {
  canClearSecret, hasEffectWhateverFound, hasSecretEffect, readsShapes, SECRET_CLEARANCES, SECRET_EFFECTS, sendVerdict,
  type SecretClearance, type SecretEffect, type SecretEvidence,
} from "./evidence.js";

// Every cell, written out apart from the table it pins: a policy change edits
// one row there and the same row here. `x` has the effect, `.` has not; for a
// send, R is refused, A is put to the user, `.` passes. The types make a new
// kind of evidence or a new effect fail to compile until it has its cells.
const COLUMNS = [
  "held", "sourced", "seen", "guessed", "page-held", "field",
  "exact", "format", "prefix", "marker", "connection", "label", "disguised-format", "disguised-guess",
  "random", "setting-guess", "uninspected",
] as const satisfies readonly SecretEvidence[];
const everyKind: Record<SecretEvidence, (typeof COLUMNS)[number]> = Object.fromEntries(COLUMNS.map((c) => [c, c])) as Record<(typeof COLUMNS)[number], (typeof COLUMNS)[number]>;

const EFFECTS: Record<SecretEffect, string> = {
  //                                     known  page   shapes         guess unknown
  "hide:output":                        "xxxx   xx     xxx.xxxx       .x    x",
  "hide:file":                          "xxxx   ..     x.......       ..    x",
  "hide:template":                      "xxxx   ..     xxx...xx       ..    x",
  "hide:beside-template":               ".x..   ..     ........       ..    .",
  "hide:page-storage":                  "xxxx   ..     xxx.xxxx       ..    x",
  "hide:record":                        "xxxx   ..     xxxxxxxx       x.    x",
  "hide:display":                       "....   ..     xxxxxx..       ..    .",
  "hide:known":                         "xxxx   ..     ........       ..    .",
  "hide:error-text":                    "xxxx   ..     xxxxxx..       ..    .",
  "withhold:work-root-env":             "xxxx   ..     xxxxxxxx       ..    x",
  "refuse:template-file":               "xxxx   ..     xxxxxxxx       xx    x",
  "withhold:reshaped":                  ".x..   ..     ........       ..    .",
  "remember:output":                    "....   .x     .xx.xxxx       ..    x",
  "seen:for-a-fact":                    "....   .x     xx..x.x.       ..    x",
  "remember:file":                      "....   ..     ........       ..    x",
  "remember:template":                  "....   ..     ........       ..    .",
  "remember:env-file":                  ".x..   ..     ........       ..    .",
  "refuse:write":                       "x...   ..     ........       ..    .",
  "refuse:command":                     "xxxx   ..     ........       ..    x",
  "refuse:tainted-command":             "xxxx   ..     xxxxxxxx       ..    x",
  "refuse:wire":                        "xxxx   ..     ........       ..    x",
  "refuse:attachment":                  "xxxx   ..     xxxxxxxx       x.    x",
  "refuse:bytes":                         "xxxx   ..     xxxxxxxx       ..    x",
  "refuse:user-channel":                "xxxx   ..     xxxxxxxx       x.    x",
  "refuse:screenshot":                  "xxxx   ..     xxxxxxxx       ..    x",
  "refuse:screenshot-credential-field": "xxxx   ..     xxxxxxxx       x.    x",
  "hold:publish":                       "xxxx   ..     xxxxxxxx       x.    x",
  "hold:publish-outside":               "xxx.   ..     xx......       ..    .",
  "hold:known-guess":                   "...x   ..     ........       ..    .",
  "hold:self-edit":                     "xxxx   ..     xxxxxxxx       x.    x",
  "restrict:result":                    "....   ..     xxxx.x..       ..    .",
  "restrict:sent":                      "xxxx   ..     xxxxxxxx       x.    x",
  "keep-taint":                         "xxxx   ..     xxxxxxxx       ..    x",
  "outlive:cleared-part":               "xx..   ..     ........       ..    .",
  "seal:undo-copy":                     "xxxx   ..     xxxxxxxx       x.    x",
};
const SEND =                             "RRRR   ..     AAAAAAAA       A.    R";
const CLEARANCES: Record<SecretClearance, string> = {
  "public":                              "....   ..     xxx.xx..       ..    .",
  "ordinary-setting":                    "....   ..     .....x..       ..    .",
  "shown-by-site":                       "....   ..     ........       x.    .",
  "user-typed":                          ".xxx   ..     xxxxxxxx       x.    .",
};

const row = (cells: string) => cells.replace(/\s+/g, "");
const rowOf = (answer: (evidence: SecretEvidence) => string) => COLUMNS.map(answer).join("");

describe("evidence × effect", () => {
  it("has a column for every kind of evidence and a row for every effect", () => {
    expect(Object.keys(everyKind)).toHaveLength(COLUMNS.length);
    expect(SECRET_EFFECTS.toSorted()).toEqual(Object.keys(EFFECTS).toSorted());
    expect(SECRET_CLEARANCES.toSorted()).toEqual(Object.keys(CLEARANCES).toSorted());
    for (const cells of [...Object.values(EFFECTS), ...Object.values(CLEARANCES), SEND]) expect(row(cells)).toHaveLength(COLUMNS.length);
  });

  it.each(SECRET_EFFECTS)("%s", (effect) => {
    expect(rowOf((evidence) => (hasSecretEffect(evidence, effect) ? "x" : "."))).toBe(row(EFFECTS[effect]));
  });

  it("send", () => {
    expect(rowOf((evidence) => ({ refuse: "R", ask: "A", pass: "." })[sendVerdict(evidence)])).toBe(row(SEND));
  });

  it.each(SECRET_CLEARANCES)("cleared by %s", (by) => {
    expect(rowOf((evidence) => (canClearSecret(evidence, by) ? "x" : "."))).toBe(row(CLEARANCES[by]));
  });

  it("a file read needs only the registry's pass; output and templates need the full scan", () => {
    expect([readsShapes("hide:file"), readsShapes("hide:output"), readsShapes("hide:template")]).toEqual([false, true, true]);
  });

  it("knows a row that everything the scan finds has", () => {
    expect([hasEffectWhateverFound("refuse:user-channel"), hasEffectWhateverFound("refuse:tainted-command")]).toEqual([true, false]);
  });
});
