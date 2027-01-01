// A key is known with letters stuck to it, before and behind, wherever its shape
// is no common thing; and each shape of the catalog says which of the two it is.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { maskSecretValues } from "../../data-lineage/secret-values.js";
import { CREDENTIAL_FREE } from "./credential-free-text.test-helper.js";
import { catalogMatches, CREDENTIAL_PATTERNS, knownKeyFormatSpans } from "./credential-patterns.js";
import { hasSecretEffect } from "./evidence.js";
import { INSIDE_BYTES, INSIDE_WORD } from "./inside-word.js";
import { scanForSecrets } from "./secret-scanner.js";
import { credentialsOfGuesses, shapesOfCredentials } from "./synthetic-credentials.test-helper.js";

/** The entries by name, and by place where several share one. */
const ENTRIES = CREDENTIAL_PATTERNS.map((entry, i) => {
  const before = CREDENTIAL_PATTERNS.slice(0, i).filter((p) => p.name === entry.name).length;
  return { entry, id: before === 0 ? entry.name : `${entry.name} #${before + 1}` };
});
const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"];
const VOWELS = new Set("aeiouyAEIOUY");

/** Every shape of the catalog, and what it needs. A new entry fails until it is
 *  here: "anywhere", "not behind a vowel" (unless its body tells), "not in a blob",
 *  "a break", or "asks for none". */
const NEEDS: Record<string, string> = {
  "OpenAI Scoped Key": "not behind a vowel", "OpenRouter Key": "anywhere", "xAI API Key": "anywhere", "Google API Key": "not in a blob",
  "Cerebras Key": "anywhere", "Groq Key": "anywhere", "Hugging Face Token": "anywhere", "Perplexity Key": "anywhere", "NVIDIA Key": "anywhere",
  "ElevenLabs Key": "not behind a vowel", "Google OAuth Client Secret": "anywhere", "Slack App Token": "anywhere", "Stripe Restricted Key": "not behind a vowel",
  "Stripe Webhook Secret": "anywhere", "AWS Temporary Key": "not in a blob", "Supabase Service Key": "anywhere", "Anthropic API Key": "anywhere",
  "OpenAI Scoped Key #2": "not behind a vowel", "OpenAI API Key": "not behind a vowel, not in a blob", "Google API Key #2": "a break", "xAI API Key #2": "anywhere",
  "Stripe Live Key": "not behind a vowel", "Stripe Test Key": "not behind a vowel", "Sendgrid Key": "anywhere", "Linear API Key": "anywhere",
  "WooCommerce Consumer Key": "not behind a vowel", "WooCommerce Consumer Secret": "a break", "Square Token": "anywhere", "Vercel Token": "anywhere",
  "Google OAuth Token": "anywhere", "npm Token": "anywhere", "Supabase Token": "anywhere", "Local Agent X Peer Token": "anywhere",
  "AWS Access Key": "not in a blob", "AWS Secret Key": "asks for none", "GCP Service Account": "asks for none",
  "GitHub PAT": "anywhere", "GitHub Fine-grained PAT": "anywhere", "GitHub OAuth": "anywhere", "GitHub App": "anywhere", "GitHub User-to-Server": "anywhere", "GitHub Refresh Token": "anywhere",
  "GitLab PAT": "anywhere", "Slack Token": "anywhere", "Telegram Bot Token": "anywhere", "Discord Token": "asks for none",
  "Private Key (PEM)": "asks for none", "Private Key Marker (PEM)": "asks for none", JWT: "anywhere",
  "Database Connection String": "asks for none", "Database Connection String #2": "asks for none", "Database Connection String #3": "asks for none",
  "Bearer Token": "asks for none", "OAuth Token (oauth: prefix)": "a break", "Basic Auth Header": "asks for none", "Password in URL": "a break", "Key-Value Secret": "asks for none", "Base64 Secret Assignment": "asks for none",
};

const needs = (rule: (typeof CREDENTIAL_PATTERNS)[number]["insideWord"]): string =>
  "asksForNone" in rule ? "asks for none" : "needsBreak" in rule ? "a break" : [...(rule.endsWords ? ["not behind a vowel"] : []), ...(rule.blobOf ? ["not in a blob"] : [])].join(", ") || "anywhere";

const isRefused = (text: string): boolean => scanForSecrets(text).matches.some((m) => hasSecretEffect(m, "refuse:bytes"));

it("every shape of the catalog says whether it needs a break", () => {
  expect(Object.fromEntries(ENTRIES.map(({ entry, id }) => [id, needs(entry.insideWord)]))).toEqual(NEEDS);
});

it("one that asks for no break has none in its pattern, and a rule that drops a match has a longest length", () => {
  for (const { entry, id } of ENTRIES) if ("asksForNone" in entry.insideWord) expect(entry.regex.source, id).not.toMatch(/^\\b|^\(\?<!|\\b$|\(\?!\[[^\]]*\]\)$/);
  for (const { overlaps, regex, name } of INSIDE_WORD) if (overlaps) expect(regex.source, name).not.toMatch(/,\}|[\])][*+]/);
});

describe("a key with a letter stuck to it", () => {
  const guesses = credentialsOfGuesses(5), known = shapesOfCredentials(5);
  const FOUND = ENTRIES.filter(({ entry }) => "shape" in entry.insideWord).map(({ entry, id }) => [id, known[id] ?? [guesses[id]], entry] as const);

  it.each(FOUND)("is known: %s", (id, shapes, entry) => {
    const missed: string[] = [];
    for (const make of shapes) for (const letter of LETTERS) {
      const key = make();
      if (!(NEEDS[id].startsWith("not behind a vowel") && VOWELS.has(letter)) && !isRefused(`x\n${letter}${key} y`)) missed.push(`${letter} before ${key}`);
      if (!isRefused(`x\n${key}${letter} y`)) missed.push(`${letter} behind ${key}`);
      if (!isRefused(`x\nacsp${key}${letter}${letter} y`)) missed.push(`both of ${key}`);
    }
    // One of thirty of these has letters alone, which are a word's as well.
    expect(entry.name === "AWS Temporary Key" ? missed.filter((one) => /ASIA[A-Z]*\d/.test(one)) : missed).toEqual([]);
  });

  // Letters its body could have are taken for more of it.
  const RANGES = FOUND.filter(([, , entry]) => /\{\d+,\d*\}/.test(INSIDE_WORD.find((p) => p.name === entry.name && p.evidence === entry.evidence)!.regex.source));
  it("has shapes of more than one length", () => expect(RANGES.length).toBeGreaterThan(12));
  it.each(RANGES)("is known with up to eighty letters of one kind behind it: %s", (_id, shapes) => {
    const missed: string[] = [];
    for (const make of shapes) for (const letter of LETTERS) for (let many = 1; many <= 80; many++) {
      const key = make();
      for (const inBytes of [false, true]) if (!scanForSecrets(`x\n${key}${letter.repeat(many)} y`, inBytes).matches.some((m) => hasSecretEffect(m, "refuse:bytes"))) missed.push(`${many} ${letter} behind ${key}`);
    }
    expect(missed).toEqual([]);
  }, 120_000);

  it.each(ENTRIES.filter(({ entry, id }) => "shape" in entry.insideWord || id === "WooCommerce Consumer Secret").map(({ id }) => id))("is known in a picture's bytes whatever stands beside it: %s", (id) => {
    const missed: string[] = [];
    for (const make of known[id] ?? [guesses[id]]) for (const letter of LETTERS) for (const many of [1, 5, 17, 65, 200]) {
      const key = make(), row = letter.repeat(many);
      for (const text of [`${row}${key}`, `${key}${row}`, `${row}${key}${row}`]) if (!scanForSecrets(text, true).matches.some((m) => hasSecretEffect(m, "refuse:bytes"))) missed.push(`${many} ${letter} beside ${key}`);
    }
    expect(missed).toEqual([]);
  }, 120_000);

  it("is no name cut in the middle of a word, where a key would have ended", () => {
    for (const name of ["rk_live_Phase2ConfigurationHandler", "rk_test_Phase2ConfigurationHandler", "rk_live_Regional2ConfigurationListener"]) for (const inBytes of [false, true]) expect(scanForSecrets(`see ${name} there`, inBytes).matches, name).toEqual([]);
  });

  it("does not take long to tell in a text full of prefixes with words behind them", () => {
    for (const unit of ["sk-proj-", "sk-proj-Regional9", "rk_live_ListenerFactory", "sq0csp-Handler-", "ya29.Handler."]) {
      const from = performance.now();
      scanForSecrets(unit.repeat(Math.ceil(128 * 1024 / unit.length)));
      expect(performance.now() - from, unit).toBeLessThan(3_000);
    }
  });

  it("is known in a view of the text too: decoded, or with its letters swapped for look-alikes", () => {
    const key = known["Google API Key"][0]();
    expect(isRefused(`x ${Buffer.from(`ab${key}cd`).toString("base64")} y`)).toBe(true);
    expect(isRefused(`x ab\u200b${key.slice(0, 9)}\u200b${key.slice(9)}cd y`)).toBe(true);
  });

  it("is known behind what looks like one and is none", () => {
    const key = known["AWS Access Key"][0]();
    expect(isRefused(`xAKIAPACIFIC${key}`)).toBe(true);
    expect(isRefused(`xsk-abcdefgh${known["GitHub PAT"][0]()}`)).toBe(true);
  });

  it("is hidden in a command's output, and a file being read is left as it is", () => {
    const key = known["Groq Key"][0](), text = `"line\\n${key}"`;
    expect(maskSecretValues(text).text).not.toContain(key);
    expect(knownKeyFormatSpans(text)).toEqual([]);
  });

  it("speaks for itself under a label", () => {
    const key = known["GitHub PAT"][0]();
    const [match] = scanForSecrets(`token=x${key}`).matches;
    expect([match.evidence, match.also]).toEqual(["label", ["disguised-format"]]);
  });
});

describe("what is no key", () => {
  const HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  it.each([
    `task-${HEX.slice(0, 32)}`, `disk-${HEX.slice(0, 40)}`, `block_${HEX.slice(0, 40)}`, `check_${HEX.slice(0, 40)}`, `docs_${HEX.slice(0, 40)}`, `vcs_${HEX.slice(0, 40)}`, `task_${HEX.slice(0, 48)}`,
    "work_test_abcdefghijklmnopqrstuvwxyz", "task_live_20260101abcdefabcdefabcdef", "disk-admin-regional-logistics-streaming-handler-factory-2026", "norsk-sprogkursusundervisningsmateriale", "task-ant-design-components-library-2026",
    `${"AGEAIAIoAgBB".repeat(4)}AKIATYCACAMLQCQAUEBRaiAB${"QQFqIQIgAUEC".repeat(4)}`, "EURASIANDEVELOPMENTBANKGROUP", "AUSTRALASIANSOCIETYOFCARDIOLOGISTS", "MAFSAEDVLKEYDRRRRMEALLLSLYYPNDRKLLDYKEWSPPRVQVECPKAKIAPVEWNNPPSEKGLIVGHFSGIKYKGEKAQASEV",
  ])("%s", (text) => {
    expect(INSIDE_WORD.flatMap((p) => [...catalogMatches(p, `see ${text} here`)].map((m) => `${p.name}: ${m[0]}`))).toEqual([]);
  });

  it("no credential-free text of the corpus is taken for more than it was", () => {
    const taken = Object.values(CREDENTIAL_FREE).flat().filter((text) => INSIDE_WORD.some((p) => !catalogMatches(p, text).next().done) && !CREDENTIAL_PATTERNS.some((p) => !catalogMatches(p, text).next().done));
    expect(taken).toEqual([]);
  });

  it("noise in any alphabet comes to none: 4 MB of each", () => {
    const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", proteins = "ACDEFGHIKLMNPQRSTVWYACDEFGHIKLMN";
    const noise = randomBytes(4 << 20), spelled = (letters: string) => Array.from(noise, (byte) => letters[byte & 31]).join("");
    const texts: Record<string, string> = { base64: noise.toString("base64"), "base64 in lines": noise.toString("base64").replace(/.{76}/g, "$&\r\n"), hex: noise.toString("hex"), base32: spelled(base32), "proteins in lines": spelled(proteins).replace(/.{60}/g, "$&\n") };
    for (const [what, text] of Object.entries(texts)) expect(INSIDE_WORD.flatMap((p) => [...catalogMatches(p, text)].map((m) => `${what}: ${p.name}: ${m[0]}`))).toEqual([]);
    // Its `_` and `-` are in every prefix: four characters and forty behind them come
    // about once in 4 MB of it. No picture, archive or page is written so.
    expect(INSIDE_WORD.flatMap((p) => [...catalogMatches(p, noise.toString("base64url"))]).length).toBeLessThan(12);
  }, 60_000);
});
