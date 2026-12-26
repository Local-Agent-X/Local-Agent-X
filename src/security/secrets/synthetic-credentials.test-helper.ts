// A made-up key of each vendor's format, made when the test runs, so that the
// repository holds nothing shaped like a key. The numbers come from a seed: a
// run finds the same keys as the last one.

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LETTERS = UPPER + UPPER.toLowerCase();
const DIGITS = "0123456789";
const BASE62 = LETTERS + DIGITS;
const URL64 = `${BASE62}-_`;
const HEX = `${DIGITS}abcdef`;
const BASE32 = `${UPPER}234567`;

/** mulberry32. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One maker for each entry of the catalog that has a confirmed structure. */
export function syntheticCredentials(seed: number): Record<string, () => string> {
  const next = seeded(seed);
  const of = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  const json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = (claims: object) => `${json({ alg: "HS256", typ: "JWT" })}.${json(claims)}.${of(URL64, 43)}`;
  return {
    "OpenAI Scoped Key": () => `sk-proj-${of(URL64, 74)}T3BlbkFJ${of(URL64, 74)}`,
    "OpenRouter Key": () => `sk-or-v1-${of(HEX, 64)}`,
    "xAI API Key": () => `xai-${of(BASE62, 80)}`,
    "Google API Key": () => `AIzaSy${of(URL64, 33)}`,
    "Groq Key": () => `gsk_${of(BASE62, 52)}`,
    "Hugging Face Token": () => `hf_${of(LETTERS, 34)}`,
    "Perplexity Key": () => `pplx-${of(BASE62, 48)}`,
    "NVIDIA Key": () => `nvapi-${of(URL64, 64)}`,
    "ElevenLabs Key": () => `sk_${of(HEX, 48)}`,
    "Google OAuth Client Secret": () => `GOCSPX-${of(URL64, 28)}`,
    "Slack App Token": () => `xapp-1-A${of(UPPER + DIGITS, 10)}-${of(DIGITS, 13)}-${of(HEX, 64)}`,
    "Stripe Restricted Key": () => `rk_live_${of(BASE62, 99)}`,
    "Stripe Webhook Secret": () => `whsec_${of(BASE62, 32)}`,
    "AWS Temporary Key": () => `ASIA${of(BASE32, 16)}`,
    "Supabase Service Key": () => jwt({ iss: "supabase", ref: of(LETTERS, 20), role: "service_role" }),
    "Anthropic API Key": () => `sk-ant-api03-${of(URL64, 93)}AA`,
    "Stripe Live Key": () => `sk_live_${of(BASE62, 24)}`,
    "Stripe Test Key": () => `sk_test_${of(BASE62, 99)}`,
    "Sendgrid Key": () => `SG.${of(URL64, 22)}.${of(URL64, 43)}`,
    "WooCommerce Consumer Key": () => `ck_${of(HEX, 40)}`,
    "WooCommerce Consumer Secret": () => `cs_${of(HEX, 40)}`,
    "Vercel Token": () => `vcp_${of(BASE62, 56)}`,
    "npm Token": () => `npm_${of(BASE62, 36)}`,
    "Supabase Token": () => `sbp_${of(HEX, 40)}`,
    "Local Agent X Peer Token": () => `laxpeer_${of(URL64, 43)}`,
    "AWS Access Key": () => `AKIA${of(BASE32, 16)}`,
    "GitHub PAT": () => `ghp_${of(BASE62, 36)}`,
    "GitHub Fine-grained PAT": () => `github_pat_11${of(UPPER + DIGITS, 20)}_${of(BASE62, 59)}`,
    "GitHub OAuth": () => `gho_${of(BASE62, 36)}`,
    "GitHub App": () => `ghs_${of(DIGITS, 7)}_${jwt({ iss: of(DIGITS, 7), exp: 1_800_000_000 })}`,
    "GitHub User-to-Server": () => `ghu_${of(BASE62, 36)}`,
    "GitHub Refresh Token": () => `ghr_${of(BASE62, 36)}`,
    "GitLab PAT": () => `glpat-${of(URL64, 20)}`,
    "Slack Token": () => `xoxb-${of(DIGITS, 12)}-${of(DIGITS, 13)}-${of(BASE62, 24)}`,
    "Telegram Bot Token": () => `${of("123456789", 10)}:AA${of(URL64, 33)}`,
    "Discord Token": () => `${Buffer.from(`1${of(DIGITS, 17)}`).toString("base64")}.G${of(URL64, 5)}.${of(URL64, 38)}`,
    "Private Key (PEM)": () => `-----BEGIN PRIVATE KEY-----\n${of(`${BASE62}+/`, 64)}\n-----END PRIVATE KEY-----`,
    JWT: () => jwt({ sub: of(DIGITS, 10), iat: 1_800_000_000 }),
  };
}
