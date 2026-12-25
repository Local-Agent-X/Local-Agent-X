// What the one redactor masks beyond the reported catalog, and the words it
// must leave alone. The first table is every pattern a provider transport used
// to carry for itself (Claude's and Codex's), so none of them can come back
// unmasked now that the transports have no list of their own.
import { describe, expect, it } from "vitest";
import { redact } from "./credential-patterns.js";
import { scanForSecrets } from "./secret-scanner.js";

const MIXED = "Zq8Rk2Wm5Tn9Xc4Vb7Lp"; // 20 characters, both cases and digits
const LONG = `${MIXED}${MIXED}`;
const HEX32 = "550e8400e29b41d4a716446655440000";
const part = (json: string) => Buffer.from(json).toString("base64url");
const SHORT_JWT = `${part('{"alg":"HS256"}')}.${part('{"sub":"1"}')}.c2lnbmF0dXJl`;

/** [what it is, the text, the masked text] */
type Row = [name: string, text: string, masked: string];

const TRANSPORTS_MASKED: Row[] = [
  // Claude: /sk-ant-[a-zA-Z0-9_\-]+/ and /sk-ant-oat[a-zA-Z0-9_\-]+/
  ["an Anthropic API key", `key sk-ant-api03-${LONG} refused`, "key sk-a...[REDACTED] refused"],
  ["an Anthropic API key with - and _ in its body", `sk-ant-api03-${MIXED}_ab-CD_${MIXED}-AA`, "sk-a...[REDACTED]"],
  ["a short Anthropic API key", "key sk-ant-api03-Zq8R refused", "key [REDACTED] refused"],
  ["an Anthropic key with no type tag", "sk-ant-abcdefgh", "[REDACTED]"],
  ["an Anthropic OAuth token", `sk-ant-oat01-${LONG}`, "sk-a...[REDACTED]"],
  ["a short Anthropic OAuth token", "sk-ant-oat01-Zq8R", "[REDACTED]"],
  ["an Anthropic key glued onto a letter", `xsk-ant-api03-${LONG}`, "xsk-a...[REDACTED]"],
  ["a short Anthropic key glued onto a letter", "xsk-ant-api03-Zq8R", "x[REDACTED]"],
  // Claude: /oauth:[a-zA-Z0-9_\-\.]+/
  ["an oauth: value", `oauth:${LONG}`, "oauth:Zq8R...[REDACTED]"],
  ["a short oauth: value", "PASS oauth:x1y2z3 sent", "PASS oauth:[REDACTED] sent"],
  ["an oauth: value with dots", "oauth:Zq8R.k2Wm.5Tn9", "oauth:[REDACTED]"],
  ["an oauth: Anthropic token", `oauth:sk-ant-oat01-${LONG}`, "oauth:sk-a...[REDACTED]"],
  // Both: /Bearer\s+[a-zA-Z0-9_\-\.]+/i
  ["a bearer token", `Bearer ${LONG} refused`, "Bearer Zq8R...[REDACTED] refused"],
  ["a short bearer token", "Bearer Zq8Rk2Wm refused", "Bearer [REDACTED] refused"],
  ["a lower-case bearer", "bearer Zq8R.k2Wm.5Tn9", "bearer [REDACTED]"],
  ["a bearer token on the next line", "Bearer\n  Zq8Rk2Wm", "Bearer\n  [REDACTED]"],
  ["a letters-only bearer token in its header", "Authorization: Bearer abcdefgh", "Authorization: Bearer [REDACTED]"],
  ["a bearer key", "Bearer sk-Zq8Rk2Wm", "Bearer [REDACTED]"],
  // Codex: /sk-[a-zA-Z0-9_\-]+/
  ["an OpenAI key", `sk-${LONG}`, "sk-Z...[REDACTED]"],
  ["a short OpenAI key", "Incorrect API key provided: sk-Zq8Rk2Wm.", "Incorrect API key provided: [REDACTED]."],
  ["a digits-only local key", "sk-1234", "[REDACTED]"],
  ["an OpenAI project key", `sk-proj-${LONG}`, "sk-p...[REDACTED]"],
  ["a project key with - and _ early in its body", `sk-proj-Zq8_Rk2-Wm5_${LONG}`, "sk-p...[REDACTED]"],
  ["a project key with - and _ late in its body", `sk-proj-${LONG}_Tail-Tail`, "sk-p...[REDACTED]"],
  ["a short project key", "sk-proj-Zq8R", "[REDACTED]"],
  ["a service-account key", `sk-svcacct-${LONG}`, "sk-s...[REDACTED]"],
  ["an admin key", `sk-admin-${LONG}`, "sk-a...[REDACTED]"],
  ["an OpenRouter key", `sk-or-v1-${HEX32}${HEX32}`, "sk-o...[REDACTED]"],
  ["a key after an underscore", `key_sk-${LONG}`, "key_sk-Z...[REDACTED]"],
  ["a key glued onto a letter", `xsk-${LONG}`, "xsk-Z...[REDACTED]"],
  ["a project key glued onto a word", `tokensk-proj-${LONG}`, "tokensk-p...[REDACTED]"],
  ["a key after an escaped newline", "sent:\\nsk-Zq8Rk2Wm", "sent:\\n[REDACTED]"],
  ["a key after a percent-encoding", "k%3Dsk-Zq8Rk2Wm", "k%3D[REDACTED]"],
  ["a key after a unicode escape", "\\u003Dsk-Zq8Rk2Wm", "\\u003D[REDACTED]"],
];

const NEWLY_MASKED: Row[] = [
  ["a short JWT", `token ${SHORT_JWT} expired`, "token eyJh...[REDACTED] expired"],
  ["a JWT with no signature", `${part('{"alg":"none"}')}.${part('{"sub":"1"}')}.`, "eyJh...[REDACTED]"],
  ["a JWT glued onto text", `x${SHORT_JWT}`, "xeyJh...[REDACTED]"],
  ["a bearer JWT", `Bearer ${SHORT_JWT}`, "Bearer eyJh...[REDACTED]"],
  ["a percent-encoded bearer", "Bearer%20Zq8Rk2Wm", "Bearer%20[REDACTED]"],
  ["a bearer token with base64 characters", "Bearer Zq8R/k2+Wm==", "Bearer [REDACTED]"],
  ["an Authorization header with no scheme", "authorization: Zq8Rk2Wm", "authorization: [REDACTED]"],
  ["a JSON Authorization header", '{"Authorization":"Bearer Zq8R"}', '{"Authorization":"Bearer [REDACTED]"}'],
  ["an escaped JSON Authorization header", '{\\"authorization\\":\\"Zq8Rk2Wm\\"}', '{\\"authorization\\":\\"[REDACTED]\\"}'],
  ["short basic credentials", "Authorization: Basic dTpw", "Authorization: Basic [REDACTED]"],
  ["an xAI key", `xai-${LONG}${LONG}`, "xai-...[REDACTED]"],
  ["a short xAI key", "xai-Zq8Rk2Wm5Tn9", "[REDACTED]"],
  ["an xAI key glued onto a letter", `xxai-${LONG}`, "xxai-...[REDACTED]"],
  ["a Google key in a URL", `https://g.example.test/v1?key=AIza${MIXED}abcdefghijklmno&alt=sse`, "https://g.example.test/v1?key=AIza...[REDACTED]&alt=sse"],
  ["a Google key cut short", "key AIzaZq8Rk2Wm", "key [REDACTED]"],
  ["a Google key glued onto a letter", `xAIza${MIXED}abcdefghijklmno`, "xAIza...[REDACTED]"],
  ["a newer Gemini key", `AQ.Ab8_${LONG}`, "AQ.A...[REDACTED]"],
  ["a Google access token", `ya29.${LONG}`, "ya29...[REDACTED]"],
];

const LEFT_ALONE = [
  "the task-runner setting", "sk-learn and sk-learn2", "a risk-free trial", "the desk- prefix", "disk-full on disk-01", "ask-user", "sk-SK locale",
  "C:\\task-runner\\bin", "/v1/task-runner/v2", "sk-supplement-formula-2026", ".sk-cube1 .sk-chase-dot", "sk-container-id-1",
  "task-admin-panel", "task-ant-hill", "disk-project-v2",
  `task-${HEX32}`, "task-550e8400-e29b-41d4-a716-446655440000", "task-proj-550e8400-e29b-41d4-a716-446655440000",
  "task-01HZXK3V9QJ8W7R6T5Y4M3N2B1", "task-V1StGXR8Z5jdHi6BmyT4a",
  "keys start with sk-ant-api03- or sk-ant-oat01-", "paste your sk-ant-... key", "sk-proj-",
  "xai-grok-4", "xai-grok4-fast-reasoning",
  "send a Bearer token.", "Bearer token-based auth", "Bearer JWTs", "the bearer of bad news", "Bearer Authentication", "bearer 401", "a Bearer access_token",
  'WWW-Authenticate: Bearer realm="api", error="invalid_token"',
  "missing Authorization: Bearer header", "authorization: required", "authorization: getAuthHeader(1)",
  'curl -H "Authorization: Bearer YOUR_API_KEY"', "Authorization: Bearer ${token}", "Authorization: Bearer <token>",
  "oauth:login", "urn:ietf:wg:oauth:2.0:oob", "urn:ietf:params:oauth:token-type:jwt",
  "keyJsonSerializer.parse(keyJson.value)",
];

describe("the redactor's mask-only shapes", () => {
  it.each([...TRANSPORTS_MASKED, ...NEWLY_MASKED])("masks %s", (_name, text, masked) => {
    expect(redact(text)).toBe(masked);
  });

  it.each([...TRANSPORTS_MASKED, ...NEWLY_MASKED])("changes nothing on a second pass: %s", (_name, text) => {
    expect(redact(redact(text))).toBe(redact(text));
  });

  it.each(LEFT_ALONE)("leaves %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  it("does not make a short value a finding: masking it never blocks or asks", () => {
    for (const text of ["Bearer Zq8Rk2Wm", "sk-1234", "oauth:x1y2z3", "sk-ant-api03-Zq8R"]) {
      expect(scanForSecrets(text).clean, text).toBe(true);
    }
  });

  it("stays quick on long runs with no credential in them", () => {
    const start = performance.now();
    for (const unit of ["a", "sk-", "eyJ", "xsk-ant-", "AIza", "Bearer ", "authorization:", "xai-a_", "a.b"]) redact(unit.repeat(Math.ceil(150_000 / unit.length)));
    expect(performance.now() - start).toBeLessThan(10_000);
  });
});
