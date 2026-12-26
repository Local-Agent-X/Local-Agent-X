import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_ENV_PREFIXES,
  CREDENTIAL_KEY_PATTERNS,
  redact,
} from "../src/security/secrets/index.js";
import { redactCredentials } from "../src/security/secrets/index.js";
import { maskSecretValues } from "../src/data-lineage/index.js";
import { catalogMatches, CREDENTIAL_PATTERNS, maskForDisplay, maskValue } from "../src/security/secrets/credential-patterns.js";

const TAIL = "abcdef1234567890ABCDEFGH";
const MIXED = "Zq8Rk2Wm5Tn9Xc4Vb7Lp".repeat(5);
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

describe("credential-patterns — env-var name scrubbing", () => {
  it.each([
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENAI_REALTIME_KEY",
    "XAI_API_KEY",
    "CEREBRAS_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "GEMINI_API_KEY",
    "GITHUB_TOKEN",
    "GITLAB_TOKEN",
    "SLACK_BOT_TOKEN",
    "DISCORD_TOKEN",
    "BRAVE_API_KEY",
    "NOTION_TOKEN",
    "VERCEL_TOKEN",
    "STRIPE_SECRET_KEY",
    "SUPABASE_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "NPM_TOKEN",
    "HF_TOKEN",
    "HUGGINGFACE_API_KEY",
    "SMTP_PASSWORD",
    "IMAP_PASS",
    "DEEPSEEK_API_KEY",
    "VOICE_TOOLS_OPENAI_KEY",
    "SOMETHING_KEY",
    "SOMETHING_TOKEN",
    "SOMETHING_SECRET",
    "SOMETHING_PASSWORD",
  ])("flags %s as credential-bearing", (name) => {
    expect(CREDENTIAL_ENV_PREFIXES.test(name)).toBe(true);
  });

  it.each(["PATH", "HOME", "USERPROFILE", "NODE_ENV", "LAX_PORT", "LAX_DATA_DIR"])(
    "leaves %s alone",
    (name) => {
      expect(CREDENTIAL_ENV_PREFIXES.test(name)).toBe(false);
    },
  );
});

describe("credential-patterns — inline value redaction", () => {
  // One example for every shape in CREDENTIAL_KEY_PATTERNS. If a new pattern
  // is added without a fixture line here, this fixture stops covering the union.
  const fixtures: Array<[string, string]> = [
    ["Anthropic key", `sk-ant-${TAIL}${TAIL}`],
    ["OpenAI scoped key", `sk-proj-abcdefghij1234567890ABCD`],
    ["OpenAI key", `sk-${TAIL}${TAIL}`],
    ["Google API key", `AIza${"a".repeat(35)}`],
    ["GitHub PAT", `ghp_abcdefghij1234567890ABCDEFGHIJ123456`],
    ["GitHub fine-grained PAT", `github_pat_${TAIL}${TAIL}`],
    ["GitHub OAuth", `gho_abcdefghij1234567890ABCDEFGHIJ123456`],
    ["GitHub User-to-Server", `ghu_abcdefghij1234567890ABCDEFGHIJ123456`],
    ["GitHub refresh", `ghr_abcdefghij1234567890ABCDEFGHIJ123456`],
    ["GitHub App install", `ghs_abcdefghij1234567890ABCDEFGHIJ123456`],
    ["Slack bot", `xoxb-${TAIL}-${TAIL}`],
    ["Telegram bot token", `123456789:${"A".repeat(35)}`],
    ["Discord token", `M${"A".repeat(23)}.Gabcd1.${"a".repeat(27)}`],
    ["GitLab PAT", `glpat-${TAIL}`],
    // The exact formats, whose bodies must look random.
    ["OpenAI scoped key, whole", `sk-proj-${MIXED.slice(0, 60)}_${MIXED.slice(0, 20)}`],
    ["OpenRouter", `sk-or-v1-${"3f9a1c0e7b2d4f6a".repeat(4)}`],
    ["xAI, whole", `xai-${MIXED.slice(0, 80)}`],
    ["Google API key, random", `AIza${MIXED.slice(0, 35)}`],
    ["Cerebras", `csk-${MIXED.toLowerCase().slice(0, 48)}`],
    ["Groq", `gsk_${MIXED.slice(0, 52)}`],
    ["Hugging Face", `hf_${"AbCdEfGhIjKlMnOpQ".repeat(2)}`],
    ["Perplexity", `pplx-${MIXED.slice(0, 48)}`],
    ["NVIDIA", `nvapi-${MIXED.slice(0, 64)}`],
    ["ElevenLabs", `sk_${"3f9a1c0e7b2d4f6a".repeat(3)}`],
    ["Google OAuth client secret", `GOCSPX-${MIXED.slice(0, 28)}`],
    ["Slack app token", `xapp-1-A0123456789-1234567890123-${"3f9a1c0e7b2d4f6a".repeat(4)}`],
    ["Stripe restricted", `rk_live_${MIXED.slice(0, 40)}`],
    ["Stripe webhook secret", `whsec_${MIXED.slice(0, 32)}`],
    ["AWS temporary key", `ASIA${"ZQ7RK2WM5TN3XC4V"}`],
    ["Supabase service key", `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ role: "service_role", iss: "supabase" })}.${MIXED.slice(0, 43)}`],
    ["AWS access key", `AKIAABCDEFGHIJKLMNOP`],
    ["AWS secret key", `aws_secret_access_key = ${"A".repeat(40)}`],
    ["GCP service account", `"type": "service_account"`],
    ["Linear API", `lin_api_${TAIL}`],
    ["Stripe live", `sk_live_${TAIL}`],
    ["Stripe test", `sk_test_${TAIL}`],
    ["WooCommerce consumer key", `ck_${"a".repeat(40)}`],
    ["WooCommerce consumer secret", `cs_${"0".repeat(40)}`],
    ["Square", `sq0abc-${TAIL}`],
    ["xAI", `xai-${TAIL}`],
    ["Vercel", `vcp_${TAIL}${TAIL}`],
    ["Google OAuth access token", `ya29.${TAIL}${TAIL}`],
    ["npm", `npm_abcdefghij1234567890ABCDEFGHIJ123456`],
    ["Supabase", `sbp_${TAIL}`],
    ["Local Agent X peer token", `laxpeer_${"Q7-x_9".repeat(7)}a`],
    ["SendGrid", `SG.${TAIL}.${TAIL}`],
    ["JWT", `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(20)}`],
    ["Bearer header", `Authorization: Bearer ${TAIL}${TAIL}`],
    ["oauth: token", `PASS oauth:${TAIL}${TAIL}`],
    ["Basic header", `Authorization: Basic ${TAIL}${TAIL}==`],
    ["api_key=value", `api_key="${TAIL}abc"`],
    ["client_secret base64", `client_secret: ${"A".repeat(40)}=`],
    ["Database URL (also covers password-in-URL)", `postgres://user:pass@db.example.com:5432/mydb`],
    ["Database URL with its password in the query", `postgres://db.example.com/mydb?user=app&password=pw9`],
    ["Database URL with a token as its user", `redis://q7RzLm2Vx9Tb4Kd8Ws3N@h:6379`],
    [
      "PEM private key",
      `-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAKCAQEAvJ34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1PtQQ\n-----END RSA PRIVATE KEY-----`,
    ],
  ];

  it.each(fixtures)("%s — leaks no plaintext suffix after redact()", (_label, secret) => {
    const before = `prefix ${secret} suffix`;
    const after = redact(before);
    expect(after).not.toBe(before);
    // The original secret's tail must not appear verbatim in the output.
    const tail = secret.slice(-12);
    expect(after).not.toContain(tail);
  });

  it("redactCredentials and redact() produce identical output", () => {
    const fixtureText = fixtures.map(([, s]) => s).join("\n");
    expect(redactCredentials(fixtureText)).toBe(redact(fixtureText));
  });

  // A masked text that still had a credential's shape was masked again, whole,
  // and its masked form registered as a secret (review of 2026-12-25).
  it.each(fixtures)("%s: once masked, in any of the app's own ways, it is no secret", (_label, value) => {
    const matched = CREDENTIAL_PATTERNS.filter((p) => !p.marker).flatMap((p) => [...catalogMatches(p, value)].map((m) => ({ p, m })));
    for (const { p, m } of matched) {
      const secret = m[1] || p.secretPart?.exec(m[0])?.[1] || m[0];
      for (const mask of ["<set>", "****", maskForDisplay(secret), maskValue(secret)]) {
        const shown = value.replace(secret, mask);
        expect(CREDENTIAL_PATTERNS.filter((q) => !q.marker).flatMap((q) => [...catalogMatches(q, shown)].map((x) => x[0])), shown).toEqual([]);
        expect(redact(shown)).toBe(shown);
      }
    }
    const once = maskSecretValues(value).text;
    expect(maskSecretValues(once).values).toEqual([]);
    expect(redact(redact(value))).toBe(redact(value));
  });

  it("a masked address beside a real one hides the real one", () => {
    const real = "postgres://b:hunter2x@h2/db";
    for (const text of [`postgres://a:<set>@h1,${real}`, `postgres://a:<set>@h1/db ${real}`]) {
      expect(maskSecretValues(text).text).not.toContain("hunter2x");
      expect(redact(text)).not.toContain("hunter2x");
    }
  });

  it("every pattern in CREDENTIAL_KEY_PATTERNS matches at least one fixture", () => {
    const fixtureText = fixtures.map(([, s]) => s).join("\n");
    for (const pattern of CREDENTIAL_KEY_PATTERNS) {
      const p = new RegExp(pattern.source, pattern.flags);
      expect(p.test(fixtureText), `no fixture matches ${pattern}`).toBe(true);
    }
  });
});

describe("credential-patterns — cross-scrubber coverage", () => {
  it("a fake Anthropic key is caught by env-name match AND inline redaction", () => {
    const secret = `sk-ant-${TAIL}${TAIL}`;
    // Env-name path: a variable named ANTHROPIC_API_KEY would be filtered.
    expect(CREDENTIAL_ENV_PREFIXES.test("ANTHROPIC_API_KEY")).toBe(true);
    // Inline path: the same value embedded in a string gets masked.
    const masked = redact(`leaked=${secret}`);
    expect(masked).not.toContain(secret);
    expect(masked).toContain("[REDACTED]");
  });
});
