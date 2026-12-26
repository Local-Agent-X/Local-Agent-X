// No entry of the catalog may come to protect a real key less than it did. One
// row per entry, and for a well-formed key of it, standing alone in the text:
//   F  hidden in a file being read      O  hidden in a command's output
//   A  a send is asked about at least   S  it scores against the chat
// Each row is what 8fc52b645 did, before the lists became one (a dot: it did
// not), measured there over the same 200 keys, and how many of them fell short
// of it even then. An entry may do more than its row, and never less. A new entry fails until it has a row and a maker of its keys; a
// vendor whose pages say nothing of a format is no reason to lower one.
import { describe, expect, it } from "vitest";
import { maskSecretValues } from "../../data-lineage/secret-values.js";
import { classifyData } from "../../threat/classification.js";
import { checkOutboundRequest } from "../../tools/http-egress-guard.js";
import { CREDENTIAL_PATTERNS } from "./credential-patterns.js";
import { credentialsOfGuesses, syntheticCredentials, valuesByTexture } from "./synthetic-credentials.test-helper.js";

const AT_LEAST: Record<string, readonly [cells: string, short: number]> = {
  "OpenAI Scoped Key": ["FOA.", 0],
  "OpenRouter Key": ["FO..", 0],
  "xAI API Key": ["FOAS", 0],
  "Google API Key": [".OAS", 0],
  "Cerebras Key": ["FO..", 0],
  "Groq Key": ["FOA.", 1],
  "Hugging Face Token": ["FOA.", 0],
  "Perplexity Key": ["FOA.", 1],
  "NVIDIA Key": ["FOA.", 0],
  "ElevenLabs Key": ["FO..", 0],
  "Google OAuth Client Secret": ["FOA.", 11],
  "Slack App Token": ["FOA.", 88],
  "Stripe Restricted Key": ["FOA.", 0],
  "Stripe Webhook Secret": ["FOA.", 6],
  "AWS Temporary Key": ["FO..", 10],
  "Supabase Service Key": ["FOAS", 0],
  "Anthropic API Key": [".OAS", 0],
  "Stripe Live Key": [".OAS", 0],
  "Stripe Test Key": [".OAS", 0],
  "Sendgrid Key": [".OAS", 0],
  "WooCommerce Consumer Key": [".OAS", 0],
  "WooCommerce Consumer Secret": [".OAS", 0],
  "Vercel Token": ["..A.", 0],
  "npm Token": [".OAS", 0],
  "Supabase Token": [".OAS", 0],
  "Local Agent X Peer Token": [".OAS", 0],
  "AWS Access Key": [".OAS", 0],
  "GitHub PAT": [".OAS", 0],
  "GitHub Fine-grained PAT": [".OAS", 0],
  "GitHub OAuth": [".OAS", 0],
  "GitHub App": ["..A.", 0],
  "GitHub User-to-Server": [".OAS", 0],
  "GitHub Refresh Token": [".OAS", 0],
  "GitLab PAT": [".OAS", 0],
  "Slack Token": [".OAS", 0],
  "Telegram Bot Token": [".OAS", 5],
  "Discord Token": [".OAS", 0],
  "Private Key (PEM)": [".OAS", 0],
  "JWT": [".OAS", 0],
  "OpenAI Scoped Key #2": [".OAS", 0],
  "OpenAI API Key": [".OAS", 0],
  "Google API Key #2": [".OAS", 0],
  "xAI API Key #2": [".OAS", 0],
  "Linear API Key": [".OAS", 0],
  "Square Token": [".OAS", 0],
  "Google OAuth Token": ["..AS", 0],
  "AWS Secret Key": [".OAS", 0],
  "GCP Service Account": ["..A.", 0],
  "Private Key Marker (PEM)": ["..AS", 0],
  "Database Connection String": [".OA.", 0],
  "Database Connection String #2": [".OAS", 0],
  "Database Connection String #3": [".OA.", 1],
  "Bearer Token": [".OAS", 0],
  "OAuth Token (oauth: prefix)": [".OA.", 0],
  "Basic Auth Header": [".OA.", 0],
  "Password in URL": [".OA.", 0],
  "Key-Value Secret": [".OAS", 0],
  "Base64 Secret Assignment": [".OAS", 0],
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
    expect(Object.keys(AT_LEAST).toSorted()).toEqual(ENTRIES.toSorted());
    expect(Object.keys(makers()).toSorted()).toEqual(ENTRIES.toSorted());
  });

  it.each(Object.entries(AT_LEAST).map(([name, [cells, short]]) => [name, cells, short] as const))("%s: %s", (name, cells, short) => {
    const worse = keysOf(name).filter((key) => lost(cells, protectionOf(`x ${key} y`)) !== "");
    expect(worse.length, worse[0]).toBeLessThanOrEqual(short);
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
