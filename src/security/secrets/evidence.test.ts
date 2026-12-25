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
  "held", "sourced", "seen", "page-held", "field",
  "exact", "format", "marker", "connection", "label", "disguised-format", "disguised-guess",
  "random", "setting-guess", "uninspected",
] as const satisfies readonly SecretEvidence[];
const everyKind: Record<SecretEvidence, (typeof COLUMNS)[number]> = Object.fromEntries(COLUMNS.map((c) => [c, c])) as Record<(typeof COLUMNS)[number], (typeof COLUMNS)[number]>;

const EFFECTS: Record<SecretEffect, string> = {
  //                                     known  page   shapes         guess unknown
  "hide:output":                        "xxx    xx     xx.xxxx        .x    x",
  "hide:file":                          "xxx    ..     x......        ..    x",
  "hide:template":                      "xxx    ..     xx...xx        ..    x",
  "hide:beside-template":               ".x.    ..     .......        ..    .",
  "hide:page-storage":                  "xxx    ..     .x.xxxx        ..    x",
  "hide:record":                        "xxx    ..     .xxxxxx        x.    x",
  "hide:display":                       "...    ..     xxxxx..        ..    .",
  "hide:known":                         "xxx    ..     .......        ..    .",
  "hide:error-text":                    "xxx    ..     xxxxx..        ..    .",
  "withhold:work-root-env":             "xxx    ..     .xxxxxx        ..    x",
  "refuse:template-file":               "xxx    ..     .xxxxxx        xx    x",
  "withhold:reshaped":                  ".x.    ..     .......        ..    .",
  "remember:output":                    "...    .x     .x.xxxx        ..    x",
  "remember:file":                      "...    ..     .......        ..    x",
  "remember:template":                  "...    ..     .......        ..    .",
  "remember:env-file":                  ".x.    ..     .......        ..    .",
  "refuse:write":                       "x..    ..     .......        ..    .",
  "refuse:command":                     "xxx    ..     .......        ..    x",
  "refuse:tainted-command":             "xxx    ..     .xxxxxx        ..    x",
  "refuse:wire":                        "xxx    ..     .......        ..    x",
  "refuse:attachment":                  "xxx    ..     .xxxxxx        x.    x",
  "refuse:user-channel":                "xxx    ..     .xxxxxx        x.    x",
  "refuse:screenshot":                  "xxx    ..     .xxxxxx        ..    x",
  "refuse:screenshot-credential-field": "xxx    ..     .xxxxxx        x.    x",
  "hold:publish":                       "xxx    ..     .xxxxxx        x.    x",
  "hold:self-edit":                     "xxx    ..     .xxxxxx        x.    x",
  "restrict:result":                    "...    ..     .xx.x..        ..    .",
  "restrict:sent":                      "xxx    ..     .xxxxxx        x.    x",
  "keep-taint":                         "xxx    ..     .xxxxxx        ..    x",
  "outlive:user-typed":                 "x..    ..     .x.x.x.        ..    x",
  "seal:undo-copy":                     "xxx    ..     .xxxxxx        x.    x",
};
const SEND =                             "RRR    ..     .AAAAAA        A.    R";
const CLEARANCES: Record<SecretClearance, string> = {
  "public":                              "...    ..     xx.xx..        ..    .",
  "ordinary-setting":                    "...    ..     ....x..        ..    .",
  "shown-by-site":                       "...    ..     .......        x.    .",
  "user-typed":                          ".xx    ..     .xxxxxx        x.    .",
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
