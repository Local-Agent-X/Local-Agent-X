// What the catalog's entries take, and what their rules leave alone. The false
// cases are the classes a census of 9,660 real files found (2026-12-25), each in
// words of its own; beside each stands the real thing it must not let through.
import { describe, expect, it } from "vitest";
import { classifyData } from "../../threat/classification.js";
import { maskSecretValues } from "../../data-lineage/secret-values.js";
import { checkOutboundRequest } from "../../tools/http-egress-guard.js";
import { catalogMatches, CREDENTIAL_PATTERNS, redact } from "./credential-patterns.js";
import { scanForSecrets } from "./secret-scanner.js";
import { syntheticCredentials } from "./synthetic-credentials.test-helper.js";

const names = (text: string) => scanForSecrets(text).matches.map((m) => m.pattern).filter((n) => n !== "High-Entropy Token");
const make = syntheticCredentials(7);
const BODY = "aB3xK9mQ7zR2tY5wL8nP4vC6hJ1fD0gS";

it("text an entry says stands in every match is written out in its pattern", () => {
  const holding = CREDENTIAL_PATTERNS.filter((p) => p.holds);
  expect(holding.length).toBeGreaterThan(0);
  for (const { name, holds, regex, head } of holding) {
    // Outside every group and class, so no match can go without it.
    const required = (source: string) => source.replace(/\\\//g, "/").replace(/\[(?:\\.|[^\]])*\]/g, "").replace(/\((?:\\.|[^()]|\((?:\\.|[^()])*\))*\)\??/g, "");
    expect(required(regex.source), name).toContain(holds);
    if (head) expect(required(head.source), name).toContain(holds);
  }
});

describe("a label over code", () => {
  it.each([
    "let found: { credential: CredentialResolution } | null = null;", "  token: AbortController;", "const secret: Record<string, string> = {}", "const isPassword: Record<string, unknown> = {};", "apiKey: config.apiKey!,", "const apiKey = r?.credential ?? x;",
    "const token = env.BROKER_TOKEN?.trim();", "login(secret=client_secret, id=1)", "token::make_token(x.raw())", "const token = (message.params as P)", "const TOKEN = /^(Expo)Token\\[[a-z]+\\]$/;",
    "TOKEN=<your-token-here>", "password={{OPENAI_KEY}}", "password: process.env.PGPASS", "password=MY_DB_PASSWORD", "password={{resolve:secretsmanager:prod/db:SecretString:password}}", "const token = `job-${id}`;", "x ${secret:GITHUB_TOKEN} y", "<code>TOKEN=&#36;{secret:GITHUB_TOKEN}</code>", "[![c](https://c.example/b.svg?token=aB3xK9mQ7z)](https://c.example/gh)",
  ])("is no credential: %s", (text) => {
    expect(names(text)).toEqual([]);
  });

  it.each([
    "password: CorrectHorseBattery;", "password=CorrectHorseBattery)", "secret=CorrectHorseBattery", "secret=CorrectHorseBattery;", "token: \"AbortController9x\"", "token=blue-horse-battery-lamp", `token = ${BODY};`, `https://x.example/cb?token=${BODY})`,
    "password=correct_horse_battery;", "password=Correct.Horse7!", "password: Tiger.Garden22?", "DB_PASSWORD=Correct.Horse.Battery", "token=Tiger.Garden22?", "{ secret: TigerGardenLamp, x: 1 }", "TOKEN=%41bc%2Fdefghijk", `token=<${BODY}>${BODY}`, `password=(${BODY}`, "password: (hunter2hunter2",
  ])("is one still: %s", (text) => {
    expect(names(text)).toContain("Key-Value Secret");
  });

  it("knows the name the value is assigned to, not the label's last word alone", () => {
    const seen: string[] = [];
    const label = CREDENTIAL_PATTERNS.find((p) => p.anyValue)!;
    for (const text of [`  NEXT_PUBLIC_API_KEY = "${BODY}"`, `db.password: "${BODY}"`, `a\nx-api-key: ${BODY}`]) {
      [...catalogMatches({ ...label, namesNotValue: (m) => { seen.push(`${m.name}|${m.value === BODY}|${m.before}|${m.after}`); return false; } }, text)];
    }
    expect(seen).toEqual([`NEXT_PUBLIC_API_KEY|true|  NEXT_PUBLIC_API_KEY = "|"`, `db.password|true|db.password: "|"`, "x-api-key|true|x-api-key: |"]);
  });

  it("comes to an end on a long path of names", () => {
    const started = performance.now();
    expect(names(`token=${"A_B.".repeat(40)}%`)).toEqual(["Key-Value Secret"]);
    names(`token = ${"A_B?.".repeat(4000)}%;`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("a sign-in inside an address", () => {
  it.each(["https://user:pass@example.com/x", "redis://user:pass@localhost:6379", "postgres://username:password@db/x", "postgres://${DB_USER}:${DB_PASS}@${DB_HOST}/shop", "https://<user>:<token>@github.com/o/r", "http://127.0.0.1:80@evil.example/", "http://localhost:7007@evil.example"])("is documentation: %s", (text) => {
    expect(names(text)).toEqual([]);
    expect(redact(text)).not.toBe(text); // a mask costs a display nothing
  });

  it.each(["https://alice:password@example.com", "postgres://postgres:postgres@localhost/dev", "https://user:hunter2@example.com", "http://admin:8080@example.com", `rediss://:${BODY}@cache.example:6380`, "postgres://u:pw9@h/{{resolve:x}}"])("is one still: %s", (text) => {
    expect(names(text).length).toBeGreaterThan(0);
  });

  it("a real one right behind a documented one is found", () => {
    for (const text of ["postgres://user:pass@h1,postgres://b:hunter2x@h2/db", "https://user:pass@a.example,https://b:hunter2x@c.example"]) expect(names(text).length, text).toBeGreaterThan(0);
  });
});

describe("vendors' keys", () => {
  it.each(["GitHub App", "Slack App Token", "OpenRouter Key", "Vercel Token", "Groq Key", "Hugging Face Token"])("a %s is found whole, hidden in output, scored, and stops a send", (name) => {
    const key = make[name]();
    const [m, ...more] = scanForSecrets(`key ${key} end`).matches;
    expect([m.pattern, m.startIndex, m.endIndex, more]).toEqual([name, 4, 4 + key.length, []]);
    expect(maskSecretValues(`key ${key} end`).text).toBe(`key ${key.slice(0, 4)}**** end`);
    expect(classifyData(`key ${key} end`).labels).toContain("credentials");
    expect(checkOutboundRequest({ url: "https://api.example.com/x", method: "POST", body: `k ${key}` })).toMatchObject({ confirmable: true });
  });

  it("an exact key registers nothing, unless a label or a looser entry took it too", () => {
    expect(maskSecretValues(`x ${make["Groq Key"]()}`).values).toEqual([]);
    const key = make["Groq Key"]();
    expect(maskSecretValues(`GROQ_API_KEY=${key}`).values).toEqual([key]);
    const google = `AIza${BODY}aB3`;
    expect(maskSecretValues(`x ${google}`).values).toEqual([google]);
  });

  it("one key is one finding, though a looser prefix takes a piece of it", () => {
    const key = `sk-proj-${BODY}_${BODY}-${BODY}`;
    expect(scanForSecrets(`k ${key} e`).matches.map((m) => [m.pattern, m.endIndex - m.startIndex])).toEqual([["OpenAI Scoped Key", key.length]]);
  });

  it("is found encoded, behind a letter that breaks its start", () => {
    const text = Buffer.from(`x${make["Groq Key"]()}`).toString("base64");
    expect(scanForSecrets(text).matches.map((m) => [m.pattern, m.evidence])).toContainEqual(["Groq Key (base64)", "disguised-format"]);
  });

  it("a page's name is no Vercel token, and a certificate is no secret", () => {
    expect(names("vercel_dashboard_settings_page vercel_preview-deployments-2026")).toEqual([]);
    expect(names("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----")).toEqual([]);
    expect(names("-----BEGIN PRIVATE KEY-----")).toEqual(["Private Key Marker (PEM)"]);
  });

  it("a filler is no key, and hides none it is written on to", () => {
    expect(names(`ghp_${"x".repeat(36)}`)).toEqual([]);
    expect(names(`ghp_${BODY}aB3x${"x".repeat(20)}`)).toEqual(["GitHub PAT"]);
  });
});
