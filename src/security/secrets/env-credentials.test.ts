// Which settings of a credential file are credentials, both ways. Each name
// here was one the first rule missed, or hid for nothing (review of 2026-12-25).
import { describe, expect, it } from "vitest";
import { envCredentials } from "./env-credentials.js";
import { isPlainValue, isStrongSecret } from "./plain-value.js";
import { jwtRole } from "./public-values.js";

export const RND = "q7RzLm2Vx9Tb4Kd8Ws3N";
const SIG = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2f";
const jwt = (role: string) => `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ role, iss: "supabase", ref: "abc" })).toString("base64url")}.${SIG}`;
const secrets = (name: string, value: string, others: Array<[string, string]> = []) =>
  envCredentials([{ name, value }, ...others.map(([n, v]) => ({ name: n, value: v }))]).find((c) => c.name === name)?.secrets ?? [];
const texts = (name: string, value: string) => secrets(name, value).map((s) => s.text);

describe("a credential", () => {
  it.each([
    "PASS", "KEY", "AUTH", "SALT", "DSN", "CREDS", "CRED", "DB_PW", "GH_PAT", "JWT_SIGNING", "SESSION_SIGN", "COOKIE_SIGNING", "ENCRYPTION_IV", "HMAC", "PEPPER",
    "TOTP_SEED", "PIN", "ADMIN_PIN", "LICENSE", "SIGNING_CERT", "NEXTAUTH", "BEARER", "SUPABASE_JWT", "PWD_HASH", "TWILIO_SID", "MASTER_KEY_URL", "TOKEN_HEADER",
    "ENCRYPTION_SECRET_PATH", "PASSWORD_HOST", "ANYTHING_AT_ALL",
  ])("%s with random key material", (name) => expect(texts(name, RND)).toContain(RND));

  it.each([
    ["a webhook's path", "WEBHOOK_URL", `https://hooks.slack.com/services/T0ABCDEF1/B0ABCDEF2/${RND}`, RND],
    ["another's", "DISCORD_WEBHOOK_URL", `https://discord.com/api/webhooks/123456789012345678/${RND}`, RND],
    ["a signed address", "PRESIGNED_URL", `https://s3.amazonaws.com/b/k?X-Amz-Date=1&X-Amz-Signature=${"0a1b2c3d".repeat(8)}`, "0a1b2c3d".repeat(8)],
    ["a key in a query", "API_URL", `https://api.x.io/v1?api_key=${RND}`, RND],
    ["a storage account's key", "AZURE_STORAGE_CONNECTION_STRING", `DefaultEndpointsProtocol=https;AccountName=x;AccountKey=${RND}==;EndpointSuffix=core.windows.net`, `${RND}==`],
    ["a server's password", "DB", "Server=db;User Id=sa;Password=pw9;", "pw9"],
    ["a token as an address's user", "SENTRY", `https://${RND}@o1.ingest.sentry.io/4`, RND],
    ["a password in an address", "DATABASE_URL", "postgres://app:pw9@db/app", "pw9"],
    ["one with a slash", "MONGO_URI", "mongodb://app:p%2Fss@db/x", "p%2Fss"],
    ["a key in JSON", "SERVICE_ACCOUNT", `{"client_email":"a@b","private_key":"${RND}"}`, RND],
    ["a header", "INTERNAL_AUTHORIZATION_HEADER", `Bearer ${RND}`, RND],
    ["a service role's JWT", "SUPABASE_SERVICE_ROLE", jwt("service_role"), jwt("service_role")],
    ["a server key under a public name", "NEXT_PUBLIC_STRIPE", `sk_live_${SIG.slice(0, 24)}`, `sk_live_${SIG.slice(0, 24)}`],
    ["a phrase", "SEED_PHRASE", "abandon ability able about above absent", "abandon ability able about above absent"],
    ["any value of a password", "POSTGRES_PASSWORD", "postgres", "postgres"],
    ["a number for one", "PIN", "4839", "4839"],
  ])("%s", (_what, name, value, secret) => expect(texts(name, value)).toContain(secret));

  it("in the form the loader expands, too", () => {
    expect(secrets("REF_KEY", "${BASE}", [["BASE", `${RND}zz`]]).map((s) => s.text)).toEqual([`${RND}zz`]);
    expect(secrets("SUF_KEY", "$BASE-tail", [["BASE", `${RND}zz`]]).map((s) => s.text)).toContain(`${RND}zz-tail`);
    expect(secrets("LOOP_KEY", "${LOOP_KEY}")).toBeDefined();
  });
});

describe("not a credential", () => {
  it.each([
    ["NODE_ENV", "development"], ["PORT", "3000"], ["DATABASE_URL", "postgres://localhost:5432/app"], ["REDIS_URL", "redis://localhost:6379"], ["PRIMARY_KEY", "order_id"],
    ["SORT_KEY", "created_at"], ["CACHE_KEY", "products"], ["S3_KEY", "uploads/images"], ["IDEMPOTENCY_KEY", "request-id"], ["APP_KEY", "shop-helper"], ["TOKEN_HEADER", "X-Auth"],
    ["KEY_PATH", "./certs/dev.key"], ["TOKEN_BUDGET", "100000"], ["MAX_TOKEN", "4096"], ["ACCESS_TOKEN_EXPIRES_IN", "15m"], ["API_SECRET", "true"], ["PASSWORD_MIN_LENGTH", "8"],
    ["AUTH", "basic"], ["HMAC", "sha256"], ["LICENSE", "MIT"], ["JWT_ISSUER", "https://auth.example.com/"], ["API_KEY", "your_key_here"], ["PWD", "/home/u/app"], ["SECRET", ""],
    ["NEXT_PUBLIC_SUPABASE_ANON_KEY", jwt("anon")], ["SUPABASE_KEY", jwt("anon")], ["VITE_FIREBASE_API_KEY", `AIza${SIG.slice(0, 35)}`], ["NEXT_PUBLIC_API_KEY", RND],
    ["STRIPE_PUBLISHABLE_KEY", `pk_live_${SIG.slice(0, 24)}`], ["AWS_REGION", "us-east-1"], ["IMAGE", "registry.example.com/team/app"], ["COMMIT", "9f2e5253c8fe1b2a77d01c4e5f60718293a4b5c6"],
  ])("%s=%s", (name, value) => expect(texts(name, value)).toEqual([]));
});

describe("how far a secret can be told from ordinary text", () => {
  const strong = (name: string, value: string, others: Array<[string, string]> = []) => secrets(name, value, others)[0].strong;
  it("random text is known anywhere; a word, a word and a number, or a count only where its name is", () => {
    for (const value of [RND, "pw12ab34", "tr0ub4dor&3xyz", "correct-horse-battery-staple"]) expect(strong("DB_PASSWORD", value), value).toBe(true);
    for (const value of ["postgres", "admin123", "12345678", "hunter", "s3cr3t", "correcthorse", "minioadmin"]) expect(strong("DB_PASSWORD", value), value).toBe(false);
  });
  it("one that is another setting's value, or an address's user, host or database, is not", () => {
    expect(strong("DB_PASSWORD", "shop-helper-prod-9x", [["APP_NAME", "shop-helper-prod-9x"]])).toBe(false);
    expect(strong("DB_PASSWORD", "svc-7f3a9c1e-app", [["DATABASE_URL", "postgres://svc-7f3a9c1e-app@db/x"]])).toBe(false);
  });
});

it("a plain value, and a strong one", () => {
  for (const v of ["us-east-1", "https://abc.supabase.co", "my-shop-helper", "peter@example.com", "createdAt", "./a/b.key", "C:\\app\\x.txt", "3.5", "10s"]) expect(isPlainValue(v), v).toBe(true);
  for (const v of [RND, "aB3x", "pw12ab34", "two words", "8f14e45f-ceea-467f-9d0e-3b1c2a4d5e6f"]) expect(isPlainValue(v), v).toBe(false);
  expect([isStrongSecret(RND), isStrongSecret("pw12ab34"), isStrongSecret("my-shop-helper")]).toEqual([true, false, false]);
});

it("a JWT's role is read from its payload", () => {
  expect([jwtRole(jwt("anon")), jwtRole(jwt("service_role")), jwtRole("eyJx.eyJ!.x"), jwtRole("a.b.c")]).toEqual(["anon", "service_role", null, null]);
});

it("judges a large file in linear time", () => {
  const many = Array.from({ length: 20_000 }, (_, i) => ({ name: `API_KEY_${i}`, value: `\${API_KEY_${i + 1}}https://a.b/?x=${i}` }));
  for (const settings of [many, [{ name: "K", value: "a".repeat(1 << 20) }], [{ name: "U", value: "https://" + "a@:".repeat(1 << 18) }], [{ name: "C", value: ";a=".repeat(1 << 18) }]]) {
    const started = performance.now();
    envCredentials(settings);
    expect(performance.now() - started, settings[0].name).toBeLessThan(4000);
  }
});
