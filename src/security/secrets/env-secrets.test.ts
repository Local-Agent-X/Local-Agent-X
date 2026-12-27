// Which settings of a credential file are credentials, both ways. Each name
// here was one the first rule missed, or hid for nothing (review of 2026-12-25).
import { describe, expect, it } from "vitest";
import { envCredentials } from "./env-secrets.js";
import { isStoredSetting } from "./stored-setting.js";
import { isPlainValue, isStrongValue } from "./plain-value.js";
import { jwtRole } from "./public-values.js";

export const RND = "q7RzLm2Vx9Tb4Kd8Ws3N";
// Joined here, so that the file holds nothing shaped like a key.
const AWS_ID = ["AKIA", "Q3EGRW7MZT4KXN2P"].join("");
const SIG = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2f";
const jwt = (role: string) => `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ role, iss: "supabase", ref: "abc" })).toString("base64url")}.${SIG}`;
const secrets = (name: string, value: string, others: Array<[string, string]> = []) =>
  envCredentials([{ name, value }, ...others.map(([n, v]) => ({ name: n, value: v }))]).find((c) => c.name === name)?.secrets ?? [];
const texts = (name: string, value: string) => secrets(name, value).map((s) => s.text);

describe("a credential", () => {
  it.each([
    "PASS", "KEY", "AUTH", "SALT", "DSN", "CREDS", "CRED", "DB_PW", "GH_PAT", "JWT_SIGNING", "SESSION_SIGN", "COOKIE_SIGNING", "ENCRYPTION_IV", "HMAC", "PEPPER",
    "TOTP_SEED", "PIN", "ADMIN_PIN", "LICENSE", "SIGNING_CERT", "NEXTAUTH", "BEARER", "SUPABASE_JWT", "PWD_HASH", "MASTER_KEY_URL", "TOKEN_HEADER",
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

const STRONG = [RND, "pw12ab34", "tr0ub4dor&3xyz", "Tr0ub4dor&3", "Summer2026!", "aB3$kL9@xZ", "aB3kL9xZ7q2", "xkqjvbzmwp", "correct-horse-battery-staple", "correct horse battery staple", "my-super-secret-jwt-key", "keyboard-cat-forever",
  "PurpleMonkeyDishwasher99", "kobexarituno", "correcthorse", "hunter2hunter2"];
const COMMON = ["postgres", "postgresql", "password", "Password1", "admin123", "12345678", "hunter", "s3cr3t", "minioadmin", "changeme", "secret", "administrator", "root", "keyboard cat"];

// The table at the top of env-secrets.ts, row by row.
describe("hidden, and remembered", () => {
  const facts = (name: string, value: string) => {
    const found = secrets(name, value);
    return `${found.length > 0 ? "hide" : "show"}${found.some((s) => s.remember) ? "+remember" : ""}`;
  };
  const VENDOR = `sk_live_${SIG.slice(0, 24)}`;
  const HOOK = `https://hooks.slack.com/services/T0ABCDEF1/B0ABCDEF2/${RND}`;
  it.each([
    //  name                 vendor's secret   in an address     ordinary setting        random
    ["DB_PASSWORD", "hide+remember", "hide+remember", ["postgres", "hide"], "hide+remember"],
    ["JWT_SECRET", "hide+remember", "hide+remember", ["true", "show"], "hide+remember"],
    ["AUTH_PROVIDERS", "hide+remember", "hide+remember", ["google,github", "show"], "hide"],
    ["ALGOLIA_ADMIN", "hide+remember", "hide+remember", ["development", "show"], "hide"],
    ["MASTER_KEY_URL", "hide+remember", "hide+remember", ["https://a.io/x", "show"], "hide"],
    ["GOOGLE_SHEET_ID", "hide+remember", "hide+remember", ["my-sheet", "show"], "show"],
    ["NEXT_PUBLIC_THING", "hide+remember", "hide+remember", ["my-app", "show"], "show"],
  ] as const)("%s", (name, vendor, address, [setting, ordinary], random) => {
    expect([facts(name, VENDOR), facts(name, HOOK), facts(name, setting), facts(name, RND)]).toEqual([vendor, address, ordinary, random]);
  });

  it.each(["9f2e5253c1a7be2d04685a1c97be04f6", "JBSWY3DPEHPK3PXPJBSWY3DP", "v1stgxr8z5jdhi6bmyt3k", "QwErTyUiOpAsDfGhJkLz", "AXasdkjh2Kjh3kjhASDkjh3k4jhASDkjhasd="])("random in any alphabet is hidden under a name that says nothing, and never remembered: %s", (value) => {
    expect(facts("AZURE_OPENAI", value)).toBe("hide");
    expect(facts("API_KEY", value)).toBe("hide+remember");
  });

  it.each([
    ["USDC_TOKEN", "0xdAC17F958D2ee523a2206206994597C13D831ec7", "show"], ["NFT_CONTRACT", "0xdAC17F958D2ee523a2206206994597C13D831ec7", "show"], ["STRIPE_PRICE_PRO", "price_1MoBy5LkdIwHu7ixZhnattbh", "show"],
    ["KMS_KEY", "arn:aws:kms:us-east-1:123456789012:key/7c9e6679-7425-40de-944b-e07fc1f90ae7", "show"], ["ONESIGNAL_APP", "7c9e6679-7425-40de-944b-e07fc1f90ae7", "show"], ["RELEASE", "9f2e5253c8fe1b2a77d01c4e5f60718293a4b5c6", "show"],
    ["HEROKU_API_KEY", "7c9e6679-7425-40de-944b-e07fc1f90ae7", "hide+remember"], ["MAILGUN_KEY", "9f2e5253c8fe1b2a77d01c4e5f60718293a4b5c6", "hide"], ["API_KEY", "9f2e5253c8fe1b2a77d01c4e5f60718293a4b5c6", "hide+remember"],
    ["TWILIO_API_KEY", `SK${"9f2e5253".repeat(4)}`, "hide"], ["TWILIO_API_KEY_SID", `SK${"9f2e5253".repeat(4)}`, "show"], ["AWS_ACCESS_KEY_ID", AWS_ID, "hide"], ["API_KEY", AWS_ID, "hide"],
  ])("a vendor's identifier is one, whatever it looks like: %s=%s", (name, value, answer) => expect(facts(name, value)).toBe(answer));

  it.each([
    ["ETHEREUM_RPC_URL", `https://eth-mainnet.g.alchemy.com/v2/${RND}abcdefghijkl`, "hide"], ["INFURA_URL", "https://mainnet.infura.io/v3/9f2e5253c1a7be2d04685a1c97be04f6", "hide"], ["QUICKNODE_RPC", "https://shy-river.quiknode.pro/9f2e5253c1a7be2d04685a1c97be04f6d2e83b71/", "hide"],
    ["SHEET_URL", "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit", "show"], ["CALLBACK", "https://shop.io/v1/customers/list", "show"],
    ["SENTRY_DSN", `https://${RND}@o1.ingest.sentry.io/4`, "hide"], ["PROXY_URL", `https://${RND}@gate.example.com`, "hide+remember"], ["DIRECT_URL", "postgresql://postgres:postgres@localhost:5432/shop", "hide"],
    ["MONGO_URI", "mongodb://app:p@ss/w0rdZ9@db.host/x", "hide+remember"], ["DATABASE_URL", "postgres://localhost:5432/app?to=a@b.c", "show"],
  ])("a key in an address: %s=%s", (name, value, answer) => expect(facts(name, value)).toBe(answer));

  it("a private key is remembered whole and by its lines", () => {
    const line = `${SIG}${SIG}`.slice(0, 64);
    const found = secrets("FIREBASE_THING", `-----BEGIN PRIVATE KEY-----\n${line}\n-----END PRIVATE KEY-----\n`);
    expect(found.filter((s) => s.remember).map((s) => s.text)).toContain(line);
  });

  it("a passphrase is remembered, a common word is not, nor a bare count", () => {
    for (const value of STRONG) expect(facts("DB_PASSWORD", value), value).toBe("hide+remember");
    for (const value of [...COMMON, "834729104857"]) expect(facts("DB_PASSWORD", value), value).toBe("hide");
  });
});

describe("a stored value that is plainly a setting", () => {
  it.each([["AWS", "us-east-1"], ["X", "abc.example.com"], ["X", "https://abcdefgh.supabase.co"], ["GCP_PROJECT", "my-gcp-project-prod"], ["GITHUB_USER", "octocat"], ["API", "https://api.shop.io/v1?sslmode=require"], ["GCP", "europe-west4"], ["X", "localhost:5432"], ["KEY", `pk_live_${SIG.slice(0, 24)}`], ["COIN", "0xdAC17F958D2ee523a2206206994597C13D831ec7"]])("%s=%s is", (name, value) => expect(isStoredSetting(name, value)).toBe(true));
  it.each([...STRONG, ...COMMON, `https://hooks.slack.com/services/T0ABCDEF1/B0ABCDEF2/${RND}`, `postgres://app:${RND}@h/db`, "https://user:hunter2hunter2@h.io"])("%s is not, whatever its name", (value) => {
    for (const name of ["X", "API_KEY"]) expect(isStoredSetting(name, value), name).toBe(false);
  });
  it.each([
    ["TG", "https://api.telegram.org/bot1234567890:AAaB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xYz/sendMessage"], ["URL", `https://shop.io/magic#access_token=${RND}`], ["INVITE", `https://shop.io/reset?code=${RND}`], ["SUPABASE_URL", `https://x.supabase.co/rest/v1?k=${RND}`],
    ["RPC_URL", `https://eth-mainnet.g.alchemy.com/v2/${RND}`], ["SHEET_URL", `https://script.google.com/macros/s/AKfycb${RND}${RND}/exec`], ["ZAP", `https://api.zapier.com/x/${RND}`], ["MAKE_URL", "https://hook.eu1.make.com/abcdefghijklmnopqrstuvwxyz123456"],
    ["ICAL", "https://calendar.google.com/calendar/ical/x%40gmail.com/private-9f2e5253c1a7be2d04685a1c97be04f6/basic.ics"], ["GMAIL_ACCOUNT", "sunshine-rainbow"], ["WIFI_NAME", "sunshine"], ["DB_USER", "shop-admin-pass"], ["DB_USER", "admin"],
    ["DATABASE_NAME", "purplemonkey"], ["ROUTER_ADDRESS", "Winter-Summer"], ["SITE_LOGIN_URL", "correct-horse"], ["GITHUB_USER", "correcthorsebattery"], ["X", "Purple.Monkey.Dishwasher"], ["X", "horse.battery"], ["X", "my-gcp-project-prod"],
  ])("in doubt it is a secret: %s=%s", (name, value) => expect(isStoredSetting(name, value)).toBe(false));
  it("nor is an address with a credential under an address's name", () => expect(isStoredSetting("DATABASE_URL", "postgres://app:pw9@h/db")).toBe(false));
});

describe("how far a secret can be told from ordinary text", () => {
  const strong = (name: string, value: string, others: Array<[string, string]> = []) => secrets(name, value, others)[0].strong;
  it("random text is known anywhere; a word, a word and a number, or a count only where its name is", () => {
    for (const value of STRONG) expect(strong("DB_PASSWORD", value), value).toBe(true);
    for (const value of COMMON) expect(strong("DB_PASSWORD", value), value).toBe(false);
  });
  it("one that is another setting's value, or an address's user, host or database, is not", () => {
    expect(strong("DB_PASSWORD", "shop-helper-prod-9x", [["APP_NAME", "shop-helper-prod-9x"]])).toBe(false);
    expect(strong("DB_PASSWORD", "svc-7f3a9c1e-app", [["DATABASE_URL", "postgres://svc-7f3a9c1e-app@db/x"]])).toBe(false);
  });
});

it("a plain value, and a strong one", () => {
  for (const v of ["us-east-1", "my-shop-helper", "peter@example.com", "createdAt", "./a/b.key", "C:\\app\\x.txt", "3.5", "10s"]) expect(isPlainValue(v), v).toBe(true);
  for (const v of ["https://abc.supabase.co", RND, "aB3x", "pw12ab34", "two words", "8f14e45f-ceea-467f-9d0e-3b1c2a4d5e6f"]) expect(isPlainValue(v), v).toBe(false);
  expect([isStrongValue(RND), isStrongValue("pw12ab34"), isStrongValue("postgres")]).toEqual([true, true, false]);
});

it("a JWT's role is read from its payload", () => {
  // A role is read from claims with space after them, and from none that never close.
  const claims = (text: string) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(text).toString("base64url")}.x`;
  expect([`{"role":"anon"} \n`, `{"role":"anon"`, `{"role":"anon"}}`, `{"role":"anon"}\u00a0`].map((text) => jwtRole(claims(text)))).toEqual(["anon", null, null, null]);
  expect([jwtRole(jwt("anon")), jwtRole(jwt("service_role")), jwtRole("eyJx.eyJ!.x"), jwtRole("a.b.c")]).toEqual(["anon", "service_role", null, null]);
});

it("judges a large file in linear time", () => {
  const many = Array.from({ length: 20_000 }, (_, i) => ({ name: `API_KEY_${i}`, value: `\${API_KEY_${i + 1}}https://a.b/?x=${i}` }));
  for (const settings of [many, [{ name: "K", value: "a".repeat(1 << 20) }], [{ name: "U", value: "https://" + "a@:".repeat(1 << 18) }], [{ name: "C", value: ";a=".repeat(1 << 18) }],
    [{ name: "A", value: "x".repeat(60_000) }, { name: "B_SECRET", value: "${A}".repeat(50_000) }], Array.from({ length: 400 }, (_, i) => ({ name: `V${i}`, value: `\${V${i + 1}}\${V${i + 1}}` }))]) {
    const started = performance.now();
    envCredentials(settings);
    expect(performance.now() - started, settings[0].name).toBeLessThan(4000);
  }
});
