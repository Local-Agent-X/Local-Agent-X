// No entry of the catalog may come to protect a real key less than it did. One
// row per entry: of 200 well-formed keys of it, every shape its vendor gives in
// turn, each standing alone in the text, how many 8fc52b645 did NOT hide in a
// file being read, did not hide in a command's output, did not ask about at a
// send, did not score against the chat. An entry may lack fewer than its row, and
// never more. A new entry fails until it has a row and a maker of its keys; a
// vendor whose pages say nothing of a format is no reason to raise one.
import { describe, expect, it } from "vitest";
import { maskSecretValues } from "../../data-lineage/secret-values.js";
import { classifyData } from "../../threat/classification.js";
import { checkOutboundRequest } from "../../tools/http-egress-guard.js";
import { CREDENTIAL_PATTERNS } from "./credential-patterns.js";
import { credentialsOfGuesses, syntheticCredentials, valuesByTexture } from "./synthetic-credentials.test-helper.js";

const LACKED: Record<string, readonly [file: number, output: number, send: number, score: number]> = {
  "OpenAI Scoped Key": [0, 0, 0, 81],
  "OpenRouter Key": [0, 0, 200, 200],
  "xAI API Key": [0, 0, 0, 18],
  "Google API Key": [200, 0, 0, 0],
  "Cerebras Key": [0, 0, 200, 200],
  "Groq Key": [1, 1, 0, 200],
  "Hugging Face Token": [0, 0, 0, 200],
  "Perplexity Key": [1, 1, 0, 200],
  "NVIDIA Key": [0, 0, 0, 200],
  "ElevenLabs Key": [0, 0, 200, 200],
  "Google OAuth Client Secret": [11, 11, 0, 200],
  "Slack App Token": [0, 0, 88, 200],
  "Stripe Restricted Key": [2, 2, 0, 200],
  "Stripe Webhook Secret": [6, 6, 0, 200],
  "AWS Temporary Key": [10, 10, 200, 200],
  "Supabase Service Key": [0, 0, 0, 0],
  "Anthropic API Key": [200, 0, 0, 0],
  "Stripe Live Key": [200, 0, 0, 0],
  "Stripe Test Key": [200, 0, 0, 0],
  "Sendgrid Key": [200, 0, 0, 0],
  "WooCommerce Consumer Key": [200, 0, 0, 0],
  "WooCommerce Consumer Secret": [200, 0, 0, 0],
  "Vercel Token": [200, 200, 0, 200],
  "npm Token": [200, 0, 0, 0],
  "Supabase Token": [200, 0, 0, 0],
  "Local Agent X Peer Token": [200, 0, 0, 0],
  "AWS Access Key": [200, 0, 0, 0],
  "GitHub PAT": [200, 0, 0, 0],
  "GitHub Fine-grained PAT": [200, 0, 0, 0],
  "GitHub OAuth": [200, 0, 0, 0],
  "GitHub App": [200, 100, 0, 100],
  "GitHub User-to-Server": [200, 0, 0, 0],
  "GitHub Refresh Token": [200, 0, 0, 0],
  "GitLab PAT": [200, 0, 0, 0],
  "Slack Token": [200, 0, 0, 0],
  "Telegram Bot Token": [200, 3, 0, 3],
  "Discord Token": [200, 0, 0, 0],
  "Private Key (PEM)": [200, 0, 0, 0],
  "JWT": [200, 0, 0, 0],
  "OpenAI Scoped Key #2": [200, 0, 0, 0],
  "OpenAI API Key": [200, 0, 0, 0],
  "Google API Key #2": [200, 0, 0, 0],
  "xAI API Key #2": [200, 0, 0, 0],
  "Linear API Key": [200, 0, 0, 0],
  "Square Token": [200, 0, 0, 0],
  "Google OAuth Token": [200, 200, 0, 0],
  "AWS Secret Key": [200, 0, 0, 0],
  "GCP Service Account": [200, 200, 0, 200],
  "Private Key Marker (PEM)": [200, 200, 0, 0],
  "Database Connection String": [200, 0, 0, 200],
  "Database Connection String #2": [200, 0, 0, 0],
  "Database Connection String #3": [200, 1, 0, 200],
  "Bearer Token": [200, 0, 0, 0],
  "OAuth Token (oauth: prefix)": [200, 0, 0, 200],
  "Basic Auth Header": [200, 0, 0, 200],
  "Password in URL": [200, 0, 0, 200],
  "Key-Value Secret": [200, 0, 0, 0],
  "Base64 Secret Assignment": [200, 0, 0, 0],
};

/** Every entry by its name, and its place among those that share it. */
const ENTRIES = CREDENTIAL_PATTERNS.map((p, i) => {
  const place = CREDENTIAL_PATTERNS.slice(0, i + 1).filter((q) => q.name === p.name).length;
  return place === 1 ? p.name : `${p.name} #${place}`;
});
/** The entry's own 200 keys, whatever other entries there are. */
const makers = () => ({ ...syntheticCredentials(5), ...credentialsOfGuesses(5) });
const keysOf = (name: string) => { const make = makers()[name]; return Array.from({ length: 200 }, make); };

const protectionOf = (text: string): string => [
  maskSecretValues(text, { knownOnly: true }).masked > 0 ? "F" : ".",
  maskSecretValues(text).masked > 0 ? "O" : ".",
  checkOutboundRequest({ url: "https://api.example.com/x", method: "POST", body: text }) ? "A" : ".",
  classifyData(text).labels.some((l) => l === "credentials" || l === "secrets") ? "S" : ".",
].join("");
/** What `least` had and `now` has not. */
const lost = (least: string, now: string) => [...least].filter((c) => c !== "." && !now.includes(c)).join("");

describe("no key is protected less than it was", () => {
  it("every entry has its row and a maker of its keys", () => {
    expect(Object.keys(LACKED).toSorted()).toEqual(ENTRIES.toSorted());
    expect(Object.keys(makers()).toSorted()).toEqual(ENTRIES.toSorted());
  });

  it.each(Object.entries(LACKED).map(([name, row]) => [name, row] as const))("%s", (name, row) => {
    const now = keysOf(name).map((key) => protectionOf(`x ${key} y`));
    const lacks = [..."FOAS"].map((cell, at) => now.filter((cells) => cells[at] !== cell).length);
    expect(lacks.every((n, at) => n <= row[at]), `${lacks.join()} against ${row.join()}`).toBe(true);
  });

  it("nor is a token of a second shape under the same entry", () => {
    const blob = `vercel_blob_rw_${"aB3xK9mQ7zR2tY5w"}_${"aB3xK9mQ7zR2tY5wL8nP4vC6hJ1fD0"}`;
    expect(lost("OAS", protectionOf(`x ${blob} y`))).toBe("");
    const plainest = `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from('{"sub":"1"}').toString("base64url")}.c2lnbmF0dXJl`;
    expect(lost("S", protectionOf(`x ${plainest} y`))).toBe("");
    expect(lost("S", protectionOf("x ya29.a0Af\u200bByC1x2y3z4w5v6u7t8s9 y"))).toBe("");
  });

  it("nor is an encrypted token, or a signed one that carries plain text", () => {
    const part = (n: number) => "aB3xK9mQ7zR2tY5wL8nP4vC6hJ1fD0gS".repeat(12).slice(0, n);
    const head = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    for (const token of [
      [head({ alg: "RSA-OAEP", enc: "A256GCM" }), part(342), part(16), part(200), part(22)].join("."),
      [head({ alg: "HS256", typ: "JWT" }), Buffer.from("plain text, signed").toString("base64url"), part(43)].join("."),
    ]) expect(lost("AS", protectionOf(`x ${token} y`)), token).toBe("");
  });
});

// The entries for what stands after a label or in an address take any value, so
// what may be lost there is a kind of value: one with dots, with a bracket, all
// letters. A rule that excuses code from the label's shape once excused
// `password=Tiger.Garden22?` as a path.
const uri = encodeURIComponent;
const PLACES: Record<string, (v: string) => string> = {
  "password=": (v) => `password=${v}\n`, "password: ": (v) => `  password: ${v}\n  user: app`, "Password=…;": (v) => `Server=x;Password=${v};Encrypt=true`, "DB_PASSWORD=": (v) => `DB_PASSWORD=${v}`, "TOKEN=": (v) => `API_TOKEN=${v}\n`, "secret: …,": (v) => `{ secret: ${v}, x: 1 }`, "apiKey = …;": (v) => `const apiKey = ${v};`,
  "apiKey = \"…\"": (v) => `const apiKey = "${v}";`, "?token=": (v) => `https://a.example/cb?token=${v}`, "?token= in a link": (v) => `[a](https://a.example/cb?token=${v})`, "user:…@": (v) => `https://shop:${uri(v)}@a.example/x`, "postgres://": (v) => `postgres://app:${uri(v)}@db.example/shop`,
};

/** Of 200 values, how many were neither hidden, remembered, asked about nor
 *  scored: at 8fc52b645, or since where that is fewer. None of any not listed. */
const SHORT: Record<string, readonly [shown: number, notRemembered: number, notAsked: number, notScored: number]> = {
  "password= | random with punctuation": [10, 10, 10, 29],
  "password:  | random with punctuation": [10, 10, 10, 29],
  "Password=…; | random with punctuation": [10, 10, 10, 29],
  "DB_PASSWORD= | random with punctuation": [10, 10, 10, 29],
  "TOKEN= | random with dots": [8, 8, 8, 0],
  "TOKEN= | random with punctuation": [10, 10, 10, 29],
  "TOKEN= | words with dots and a mark": [64, 64, 64, 0],
  "secret: …, | random with dots": [8, 8, 8, 0],
  "secret: …, | random with punctuation": [10, 10, 10, 29],
  "secret: …, | words with dots and a mark": [64, 64, 64, 0],
  "apiKey = …; | random with dots": [8, 8, 8, 0],
  "apiKey = …; | random with punctuation": [10, 10, 10, 29],
  "apiKey = …; | words with dots and a mark": [64, 64, 64, 0],
  "apiKey = \"…\" | random with dots": [8, 8, 8, 0],
  "apiKey = \"…\" | random with punctuation": [10, 10, 10, 26],
  "apiKey = \"…\" | words with dots and a mark": [64, 64, 64, 0],
  "?token= | random with dots": [8, 8, 8, 0],
  "?token= | random with punctuation": [10, 10, 10, 29],
  "?token= | words with dots and a mark": [64, 64, 64, 0],
  "?token= in a link | random with dots": [8, 8, 8, 0],
  "?token= in a link | random with punctuation": [10, 10, 10, 29],
  "?token= in a link | words with dots and a mark": [64, 64, 64, 0],
  "user:…@ | random with punctuation": [0, 0, 0, 8],
  "user:…@ | words with dots, a digit and a mark": [0, 0, 0, 99],
  "user:…@ | words with dots and a mark": [0, 0, 0, 59],
  "postgres:// | random with punctuation": [0, 0, 0, 8],
  "postgres:// | words with dots, a digit and a mark": [0, 0, 0, 99],
  "postgres:// | words with dots and a mark": [0, 0, 0, 59],
};

describe("no value under a label is protected less than it was, however it looks", () => {
  it.each(Object.keys(PLACES).flatMap((place) => Object.keys(valuesByTexture(5)).map((texture) => [place, texture] as const)))("%s %s", (place, texture) => {
    const make = valuesByTexture(5)[texture];
    const short = [0, 0, 0, 0];
    let example = "";
    for (let i = 0; i < 200; i++) {
      const text = PLACES[place](make());
      const masked = maskSecretValues(text);
      const lacks = [masked.masked === 0, masked.values.length === 0, !checkOutboundRequest({ url: "https://api.example.com/x", method: "POST", body: text }), classifyData(text).labels.length === 0];
      lacks.forEach((lack, at) => { if (lack) { short[at]++; example ||= text; } });
    }
    const allowed = SHORT[`${place} | ${texture}`] ?? [0, 0, 0, 0];
    expect(short.every((n, at) => n <= allowed[at]), `${short.join()} against ${allowed.join()}, such as ${example}`).toBe(true);
  });
});
