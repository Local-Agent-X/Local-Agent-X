// The everywhere tier: redact() runs on chat text, tool metadata and memory
// writes, where a wrong mask is a permanent loss. So it masks real key formats
// and leaves everything that only resembles one.
import { randomBytes, randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redact } from "./credential-patterns.js";
import { maskKnownKeyFormats } from "./known-key-formats.js";
import { scanForSecrets } from "./secret-scanner.js";

const B62 = "Zq8Rk2Wm5Tn9Xc4Vb7Lp".repeat(8);
const HEX = "3f9a1c0e7b2d4f6a8c1e0b9d7f5a3c2e".repeat(3);
const b64 = (json: string) => Buffer.from(json).toString("base64url");
const JWT = `${b64('{"alg":"HS256"}')}.${b64('{"sub":"1"}')}.c2lnbmF0dXJl`;

const KEYS: Record<string, string> = {
  "Anthropic key": `sk-ant-api03-${B62.slice(0, 40)}_a-${B62.slice(0, 20)}AA`,
  "OpenAI project key with - and _ in its body": `sk-proj-Zq8_Rk2-Wm5_${B62.slice(0, 60)}_Tail-Tail`,
  "OpenAI service-account key": `sk-svcacct-${B62.slice(0, 80)}`,
  "OpenRouter key": `sk-or-v1-${HEX.slice(0, 64)}`,
  "xAI key with an underscore": `xai-Zq8_${B62.slice(0, 76)}`,
  "Google key ending in -": `AIza${B62.slice(0, 34)}-`,
  "Cerebras key": `csk-${B62.toLowerCase().slice(0, 48)}`,
  "Groq key": `gsk_${B62.slice(0, 52)}`,
  "Hugging Face token": `hf_${"AbCdEfGhIjKlMnOpQ".repeat(2)}`,
  "Perplexity key": `pplx-${B62.slice(0, 48)}`,
  "NVIDIA key": `nvapi-Zq8-Rk2_${B62.slice(0, 56)}`,
  "ElevenLabs key": `sk_${HEX.slice(0, 48)}`,
  "Google OAuth client secret": `GOCSPX-${B62.slice(0, 28)}`,
  "Slack app token": `xapp-1-A0123456789-1234567890123-${HEX.slice(0, 64)}`,
  "Stripe restricted key": `rk_live_${B62.slice(0, 99)}`,
  "Stripe webhook secret": `whsec_${B62.slice(0, 32)}`,
  "AWS temporary key": "ASIAZQ7RK2WM5TN3XC4V",
  "JWT with short segments": JWT,
};

/** Text the heuristic tier would mask and this one must not touch. */
const UNCHANGED = [
  "Bearer accessToken", "Bearer config.apiKey", "Bearer RFC6750", "token_type=Bearer\n2026-12-24 done", "oauth:github2",
  "npm run oauth:setup2", "oauth:read.write", "{ authorization: apiKeyV2 }", "sk-myComponent", "sk-API", "sk-3d-model",
  "PROJ sk-10452", "src/eyJabcdefgh.json",
  "the task-runner setting", "sk-learn", "risk-free", "the desk- prefix", "sk-SK", "sk-supplement-formula-2026", "sk-container-id-1",
  "sk-ToDoList", "sk-2026-12-24", "feature/sk-1234-fix-login", "/tmp/sk-7f3a/out.txt", "sk-YOUR_KEY",
  "Bearer 6750", "Bearer OAuth2", "The type is Bearer\n12345 rows", "bearer of 3rd-party", "authorization: 2026-12-24", "authorization=oauth2",
  "task-550e8400-e29b-41d4-a716-446655440000", "keyJsonSerializer.parse(keyJson.value)", "eyJhbGciOi.test", "keyJsonData.eyJ",
  "xai-grok-4-0709-fast", "xai-grok-code-fast-1-0825",
  "task-admin-Dashboard-Refactor-Phase2-Implementation-Notes-Final.md", "git checkout task-proj-Phase2-Settings-Page-Redesign-For-Mobile-App",
  "https://x.com/blog/risk-admin-Guide-To-Operational-Resilience-In-2026-Edition", "disk-admin-Tool-v2_Windows-Server-2025-Partition-Manager-Setup.exe",
  "docs/sk-proj-Migration-Guide-For-Version-2-And-Later-Releases",
  "rk_test_configuration", "rk_test_framebuffer()", "rk_prod_deployment", "rk_live_Phase2ConfigurationHandler", "fork_test_configuration", "ASIAPACIFICLOGISTICS",
  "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", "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", "whsec_ConfigurationForStripeWebhookSecret2026", "GOCSPX-your-client-secret-here", "GOCSPX-Client2-Secret-Goes-Here",
  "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", `nvapi-${"Guide2-To-The-NVIDIA-Api-".repeat(3).slice(0, 64)}`,
  `gsk_${"GroqStreamingKeyHandlerFactory2".repeat(2).slice(0, 52)}`, `pplx-${"PerplexityOnlineModelRouter7".repeat(2).slice(0, 48)}`,
  `csk-${"clientsidekeyboardnavigationhandlerfactory1"}`, "hf_hub_download_with_retries_and_backoff", "whsec_", "ASIA", "GOCSPX-", "keys start with csk- or gsk_",
];

describe("known key formats", () => {
  it.each(Object.entries(KEYS))("masks the %s, wherever it stands", (_name, key) => {
    for (const text of [`key ${key} refused`, `{"k":"${key}"}`, `https://h.example.test/v1?k=${key}&alt=sse`, `(${key})`, key]) {
      const out = redact(text);
      expect(out).toContain("[REDACTED]");
      for (let i = 6; i + 10 <= key.length; i++) expect(out, text).not.toContain(key.slice(i, i + 10));
      expect(redact(out)).toBe(out);
    }
  });

  it("masks a JWT straight after a letter", () => {
    expect(redact(`x${JWT}`)).toBe("xeyJh...[REDACTED]");
  });

  // What the checks on a key's texture cost: real keys they let through.
  it("knows a random key of each checked format nearly every time", () => {
    const B = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const make = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join("");
    const formats: Record<string, () => string> = {
      gsk: () => `gsk_${make(B, 52)}`, pplx: () => `pplx-${make(B, 48)}`, nvapi: () => `nvapi-${make(`${B}-_`, 64)}`, hf: () => `hf_${make(B.slice(0, 52), 34)}`,
      whsec: () => `whsec_${make(B, 32)}`, rk: () => `rk_live_${make(B, 99)}`, csk: () => `csk-${make(B.slice(26), 48)}`, openai: () => `sk-proj-${make(`${B}-_`, 74)}T3BlbkFJ${make(`${B}-_`, 74)}`,
      asia: () => `ASIA${make("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16)}`,
    };
    for (const [name, key] of Object.entries(formats)) {
      let missed = 0;
      for (let i = 0; i < 1000; i++) if (!maskKnownKeyFormats(key()).includes("[REDACTED]")) missed++;
      expect(missed, `${name} missed of 1000`).toBeLessThan(name === "asia" ? 70 : 40);
    }
  });

  it("masks whole key blocks, each to its own END, and leaves what is between", () => {
    const block = (body: string) => `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
    expect(redact(`a ${block("MIIE1")} b ${block("MIIE2")} c`)).toBe("a ----...[REDACTED] b ----...[REDACTED] c");
  });

  it("masks each of two JWTs in one dotted run, and keeps what is around them", () => {
    expect(redact(`a.b.${JWT}.${JWT}`)).toBe("a.b.eyJh...[REDACTED].eyJh...[REDACTED]");
  });

  it.each(UNCHANGED)("leaves %j as it is", (text) => {
    expect(redact(text)).toBe(text);
  });

  it("alters no random base64 or base64url blob", () => {
    let altered = 0;
    for (let i = 0; i < 300; i++) {
      const bytes = randomBytes(37_500);
      for (const blob of [bytes.toString("base64url"), bytes.toString("base64")]) if (maskKnownKeyFormats(blob) !== blob) altered++;
    }
    // Asked of these formats alone: the catalog's own `sk-` shape hits about one blob in 300.
    expect(altered).toBe(0);
  }, 60_000);

  it("is masking only: a format listed here alone is no finding of its own", () => {
    const names = scanForSecrets(`key ${KEYS["Hugging Face token"]}`).matches.map((m) => m.pattern);
    expect(names.filter((n) => n !== "High-Entropy Token")).toEqual([]);
  });
});
