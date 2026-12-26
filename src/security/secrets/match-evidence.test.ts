// What each finder says its finding rests on. evidence.ts decides by that
// alone, so a finder that says the wrong kind gives a value another's effects.
import { afterEach, describe, expect, it } from "vitest";
import { CREDENTIAL_PATTERNS } from "./credential-patterns.js";
import { envCredentials, envSecretEvidence } from "./env-credentials.js";
import { canClearSecret, hasSecretEffect, sendVerdict } from "./evidence.js";
import { envSecretSource, knownEvidence, registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } from "./known-secrets.js";
import { scanForSecrets, scanHeldValues, scanKnownSecretValues } from "./secret-scanner.js";
import { decodeBudgetFor, peelEncodedRuns, scanEncodedViews } from "./secret-decode-engine.js";

const VENDOR = `ghp_${"aB3x".repeat(9)}`;
const RANDOM = "q7Zp2Lx9Vw4Tn8Rk3Bm6Yd1Hc5Jf0Gs";
const VALUE = "correct-Horse7battery";
const ENV = envSecretSource("C:/p/.env");
const VAULT = vaultSecretSource("DB");
const kinds = (text: string) => scanForSecrets(text).matches.map((m) => m.evidence);
const b64 = (text: string) => Buffer.from(text).toString("base64");

describe("a match says what it rests on", () => {
  afterEach(() => { for (const source of [undefined, ENV, VAULT]) unregisterRedactedSecretValue(VALUE, source); });

  it.each([
    ["a vendor's key", `x ${VENDOR} y`, "format"],
    ["a private key's first line", "-----BEGIN PRIVATE KEY-----", "marker"],
    ["a database address with a token for its user", `postgres://${RANDOM}@db.host/x`, "connection"],
    ["a labelled value", "password: abcdef1234567890ABCDE", "label"],
    ["random-looking text", `see ${RANDOM} here`, "random"],
    ["a vendor's key, encoded", b64(`k ${VENDOR}`), "disguised-format"],
    ["a labelled value, encoded", b64("password: abcdef1234567890ABCDE"), "disguised-guess"],
    ["a vendor's key, split by a zero-width character", `x ${VENDOR.slice(0, 9)}\u200b${VENDOR.slice(9)}`, "disguised-format"],
  ] as const)("%s", (_what, text, evidence) => {
    expect(kinds(text)).toContain(evidence);
  });

  it("content the scan could not look inside", () => {
    const peeled = peelEncodedRuns(b64("nothing much to see here"), { remaining: 0 });
    expect(decodeBudgetFor(0)).toBeGreaterThan(0);
    expect(scanEncodedViews(peeled).map((m) => m.evidence)).toEqual(["uninspected"]);
  });

  // The day a label alone counts for nothing, the key under it still must.
  it.each([
    ["encoded in part", `token=%67${VENDOR.slice(1)}`],
    ["split by a zero-width character", `token=${VENDOR.slice(0, 2)}\u200b${VENDOR.slice(2)}`],
  ])("a label over a vendor's key %s rests on the key too", (_how, text) => {
    const [first, ...more] = scanForSecrets(text).matches;
    expect([first.evidence, first.also, more]).toEqual(["label", ["disguised-format"], []]);
    expect(first.pattern).toBe("Key-Value Secret");
  });

  it("a label found in a run the budget cut short does not vouch for the rest of it", () => {
    const text = b64(`password: abcdef1234567890ABCDE ${b64(b64(`k ${VENDOR}`))}`);
    const [whole] = scanEncodedViews(peelEncodedRuns(text));
    const [cut] = scanEncodedViews(peelEncodedRuns(text, { remaining: text.length * 2 }));
    expect([whole.evidence, whole.also]).toEqual(["disguised-format", undefined]);
    expect([cut.evidence, cut.also]).toEqual(["disguised-guess", ["uninspected"]]);
  });

  it("what a finding also rests on speaks where the first has no say", () => {
    // "field" stands for a guess whose own cells have been emptied: no send, no attachment.
    expect(sendVerdict("field")).toBe("pass");
    expect(sendVerdict({ evidence: "field", also: ["disguised-format"] })).toBe("ask");
    expect(sendVerdict({ evidence: "field", also: ["disguised-format", "uninspected"] })).toBe("refuse");
    expect(sendVerdict({ evidence: "label", also: ["uninspected"] })).toBe("ask"); // as today: the first answers while it has one
    expect(hasSecretEffect("field", "refuse:attachment")).toBe(false);
    expect(hasSecretEffect({ evidence: "field", also: ["disguised-format"] }, "refuse:attachment")).toBe(true);
    expect(canClearSecret({ evidence: "disguised-guess", also: ["uninspected"] }, "user-typed")).toBe(false);
  });

  it("a registered value, by the strongest of those who vouch for it, plain or encoded", () => {
    const now = () => [knownEvidence(VALUE), scanKnownSecretValues(`a ${VALUE} b`)[0]?.evidence, scanKnownSecretValues(b64(VALUE))[0]?.evidence];
    registerRedactedSecretValue(VALUE);
    expect(now()).toEqual(["seen", "seen", "seen"]);
    registerRedactedSecretValue(VALUE, ENV);
    expect(now()).toEqual(["sourced", "sourced", "sourced"]);
    registerRedactedSecretValue(VALUE, VAULT);
    expect(now()).toEqual(["held", "held", "held"]);
    unregisterRedactedSecretValue(VALUE, VAULT);
    expect(now()).toEqual(["sourced", "sourced", "sourced"]);
  });

  it("a value the open page holds is the page's, whatever the registry says", () => {
    registerRedactedSecretValue(VALUE, VAULT);
    expect(scanHeldValues(`a ${VALUE} b`, [VALUE], "Page-held Secret").map((m) => m.evidence)).toEqual(["page-held"]);
  });

  it("a dotenv file's setting: proven, or hidden to be careful", () => {
    const evidence = (name: string, value: string) => envCredentials([{ name, value }]).flatMap((c) => c.secrets.map(envSecretEvidence));
    expect(evidence("DB_PASSWORD", VALUE)).toEqual(["sourced"]);
    expect(evidence("DB_PASSWORD", "postgres")).toEqual(["setting-guess"]);
  });

  it("every entry of the catalog says what it rests on, and a confirmed one who confirms it", () => {
    const by = new Map<string, Set<string>>();
    for (const p of CREDENTIAL_PATTERNS) by.set(p.evidence, (by.get(p.evidence) ?? new Set()).add(p.type));
    expect(Object.fromEntries([...by].map(([evidence, types]) => [evidence, [...types].toSorted()]))).toEqual({
      exact: ["api_key", "cloud", "comm"], format: ["crypto"], prefix: ["api_key", "cloud", "comm", "vcs"], marker: ["cloud", "crypto"], connection: ["database"], label: ["generic"],
    });
    for (const p of CREDENTIAL_PATTERNS) {
      expect(p.source !== undefined, p.name).toBe(p.evidence === "exact" || p.evidence === "format");
      expect(p.confirmed === undefined || p.evidence === "prefix", p.name).toBe(true);
    }
  });

  it.each([
    ["the structure the vendor confirms", VENDOR, "format"],
    ["the prefix and other text", `ghp_${"a".repeat(40)}`, "prefix"],
    ["a prefix whose vendor confirms no structure", `lin_api_${RANDOM}`, "prefix"],
  ] as const)("a vendor's prefix over %s", (_what, key, evidence) => {
    expect(kinds(`x ${key} y`)).toContain(evidence);
  });
});
