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
import { credentialsOfGuesses, syntheticCredentials } from "./synthetic-credentials.test-helper.js";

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
  });
});
