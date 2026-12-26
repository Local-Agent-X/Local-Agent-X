// The searches written by hand find what the regexes beside them find, and none
// of the catalog, nor what reads it, takes time beyond the text's length.
import { describe, expect, it } from "vitest";
import { classifyData } from "../../threat/classification.js";
import { catalogMatches, CREDENTIAL_PATTERNS, redact, type CredentialPattern } from "./credential-patterns.js";
import { maskErrorText } from "./error-text-mask.js";
import { scanForSecrets } from "./secret-scanner.js";
import { credentialsOfGuesses, syntheticCredentials } from "./synthetic-credentials.test-helper.js";

/** What keeps an entry from starting inside a word: dropped for decoded bytes. */
const BOUNDARY = /^(?:\\b|\(\?<!\[[^\]]*\]\))/;

/** mulberry32, as in the makers. */
let state = 20261225;
const next = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)];

describe("a search written by hand finds what its regex finds", () => {
  const JWT = ["eyJ", "eyJ", ".", ".", "-", "_", " ", "a", "aB3xK9mQ7z", "aB3xK9mQ7zR2tY5wL8nP", "eyJhbGciOiJIUzI1NiJ9", `eyJ${"aB3x".repeat(500)}`, Buffer.from('{"role":"service_role"}').toString("base64url")];
  const PEM = ["-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----END PRIVATE KEY-----", "-----END RSA PRIVATE KEY-----", "\n", "MIIE", "-----"];

  it.each(CREDENTIAL_PATTERNS.filter((p) => p.find).map((p) => [p.name, p] as const))("%s", (_name, { regex, find, block }) => {
    let matched = 0;
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from({ length: 1 + Math.floor(next() * 14) }, () => pick(block ? PEM : JWT)).join("");
      for (const loose of [false, true]) {
        const by = new RegExp(loose ? regex.source.replace(BOUNDARY, "") : regex.source, regex.flags);
        const expected = [...text.matchAll(by)].map((m) => [m.index, ...m]);
        const found: unknown[] = [];
        for (let m = find!(text, 0, loose); m; m = find!(text, m.index + m[0].length, loose)) found.push([m.index, ...m]);
        expect(found, text).toEqual(expected);
        matched += expected.length;
      }
    }
    expect(matched).toBeGreaterThan(200);
  });
});

// A key that is nearly one, over and over: what a regex starts on and gives up,
// again from every start. The budget is for a loaded machine: alone the slowest
// takes 0.3 seconds. A search in the square of this length takes four to thirty.
const LENGTH = 256 * 1024;
const BUDGET_MS = 2500;

describe(`every entry's near misses, ${LENGTH / 1024} KB of them`, () => {
  const makers: Record<string, () => string> = { ...syntheticCredentials(3), ...credentialsOfGuesses(3) };
  const entryOf = (name: string): CredentialPattern => {
    const [, base, place] = /^(.*?)(?: #(\d))?$/.exec(name)!;
    return CREDENTIAL_PATTERNS.filter((p) => p.name === base)[Number(place ?? 1) - 1];
  };
  /** The start of a key, cut where each of its parts ends, in the middle and one
   *  short of its end; run together, in one run, and apart. */
  const startsOf = (key: string): string[] => {
    const cuts = new Set([...[...key.matchAll(/[-_.:/@=]+/g)].map((m) => m.index + m[0].length), key.length >> 1, key.length - 1]);
    return [...cuts].filter((n) => n > 1).flatMap((n) => ["", "-", "a", " "].map((between) => key.slice(0, n) + between));
  };
  const filled = (unit: string, length = LENGTH) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  const slowOnes = (runs: Iterable<readonly [what: string, run: () => unknown]>): string[] => {
    const slow: string[] = [];
    for (const [what, run] of runs) {
      const from = performance.now();
      run();
      const ms = performance.now() - from;
      if (ms > BUDGET_MS) slow.push(`${what}: ${Math.round(ms)} ms`);
    }
    return slow;
  };

  it("has a maker for every entry", () => {
    expect(new Set(Object.keys(makers).map(entryOf))).toEqual(new Set(CREDENTIAL_PATTERNS));
  });

  it.each(Object.keys(makers))("%s, in its own search, from a word's start or anywhere", (name) => {
    const entry = entryOf(name);
    const anywhere: CredentialPattern = { ...entry, loose: true, regex: new RegExp(entry.regex.source.replace(BOUNDARY, ""), entry.regex.flags) };
    expect(slowOnes(startsOf(makers[name]()).flatMap((start) => [entry, anywhere].map((p) => [`${p.loose ? "anywhere" : "raw"} ${start.slice(0, 40)}`, () => [...catalogMatches(p, filled(start))].length] as const)))).toEqual([]);
  }, 120_000);

  it.each(Object.keys(makers))("%s, in a scan, a mask, a score and an error's text", (name) => {
    const key = makers[name]();
    const part = /[-_.:/@=]+/.exec(key);
    const [short, nearly] = [`${key.slice(0, part ? part.index + part[0].length + 1 : key.length >> 1)}-`, key.slice(0, -1)].map((unit) => filled(unit));
    const readers = Object.entries({ scan: scanForSecrets, redact, score: classifyData, "error text": maskErrorText });
    expect(slowOnes([
      ...[short, nearly].flatMap((text) => readers.map(([what, read]) => [`${what}, ${text.slice(0, 40)}`, () => read(text)] as const)),
      ["scan, in base64", () => scanForSecrets(Buffer.from(short.slice(0, (LENGTH * 3) >> 2)).toString("base64"))] as const,
    ])).toEqual([]);
  }, 120_000);

  it("a value under a label, and text of one kind of character", () => {
    const texts = ["token=" + filled("a."), filled("eyJ"), filled("eyJ-"), filled("a-"), filled("a@"), filled("token="), filled("password: A_B."), Buffer.from(filled("eyJ", LENGTH >> 1)).toString("hex")];
    expect(slowOnes(texts.flatMap((text) => Object.entries({ scan: scanForSecrets, redact, score: classifyData, "error text": maskErrorText }).map(([what, read]) => [`${what}, ${text.slice(0, 20)}`, () => read(text)] as const)))).toEqual([]);
  }, 120_000);
});
