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

/** A maker for each entry whose structure nobody confirms, or that takes what
 *  stands in a credential's place: what a real one looks like, by the entry's
 *  name and, where several share it, its place among them. */
export function credentialsOfGuesses(seed: number): Record<string, () => string> {
  const next = seeded(seed);
  const of = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  return {
    "OpenAI Scoped Key #2": () => `sk-proj-${of(BASE62, 32)}`,
    "OpenAI API Key": () => `sk-${of(BASE62, 48)}`,
    "Google API Key #2": () => `AIzaSy${of(BASE62, 33)}`,
    "xAI API Key #2": () => `xai-${of(BASE62, 64)}`,
    "Linear API Key": () => `lin_api_${of(BASE62, 40)}`,
    "Square Token": () => `sq0csp-${of(URL64, 43)}`,
    "Google OAuth Token": () => `ya29.c.${of(URL64, 120)}`,
    "AWS Secret Key": () => `aws_secret_access_key = ${of(`${BASE62}+/`, 40)}`,
    "GCP Service Account": () => `{"type": "service_account", "project_id": "shop"}`,
    "Private Key Marker (PEM)": () => `-----BEGIN RSA PRIVATE KEY-----\n${of(`${BASE62}+/`, 64)}`,
    "Database Connection String": () => `postgres://app:${of(BASE62, 16)}@db.example.com:5432/shop`,
    "Database Connection String #2": () => `postgres://db.example.com/shop?user=app&password=${of(BASE62, 16)}`,
    "Database Connection String #3": () => `redis://${of(BASE62, 32)}@cache.example.com:6379`,
    "Bearer Token": () => `Authorization: Bearer ${of(URL64, 40)}`,
    "OAuth Token (oauth: prefix)": () => `oauth:${of(`${DIGITS}${UPPER.toLowerCase()}`, 30)}`,
    "Basic Auth Header": () => `Authorization: Basic ${b64(`shop:${of(BASE62, 16)}`)}`,
    "Password in URL": () => `https://shop:${of(BASE62, 16)}@example.com/x`,
    "Key-Value Secret": () => `password=${of(BASE62, 20)}`,
    "Base64 Secret Assignment": () => `client_secret: ${of(`${BASE62}+/`, 44)}`,
  };
}

/** One maker for each entry of the catalog that has a confirmed structure. */
export function syntheticCredentials(seed: number): Record<string, () => string> {
  const next = seeded(seed);
  const of = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  // A maker added later draws from numbers of its own, so the others' keys, and
  // what is on record about them, stay the same.
  const later = seeded(seed + 1);
  const json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = (claims: object) => `${json({ alg: "HS256", typ: "JWT" })}.${json(claims)}.${of(URL64, 43)}`;
  return {
    "OpenAI Scoped Key": () => `sk-proj-${of(URL64, 74)}T3BlbkFJ${of(URL64, 74)}`,
    "OpenRouter Key": () => `sk-or-v1-${of(HEX, 64)}`,
    "xAI API Key": () => `xai-${of(`${BASE62}_`, 80)}`,
    "Google API Key": () => `AIzaSy${of(URL64, 33)}`,
    "Cerebras Key": () => `csk-${Array.from({ length: 48 }, () => later().toString(36)[2]).join("")}`,
    "Groq Key": () => `gsk_${of(BASE62, 52)}`,
    "Hugging Face Token": () => `hf_${of(LETTERS, 34)}`,
    "Perplexity Key": () => `pplx-${of(BASE62, 48)}`,
    "NVIDIA Key": () => `nvapi-${of(URL64, 64)}`,
    "ElevenLabs Key": () => `sk_${of(HEX, 48)}`,
    "Google OAuth Client Secret": () => `GOCSPX-${of(URL64, 28)}`,
    "Slack App Token": () => `xapp-1-A${of(UPPER + DIGITS, 10)}-${of(DIGITS, 13)}-${of(`${DIGITS}${UPPER.toLowerCase()}`, 64)}`,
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

/** The exact formats whose vendor does not hold to one length, by the shortest and
 *  the longest whole key; every other is as long as the keys made above. */
const LENGTHS: Record<string, readonly [shortest: number, longest: number]> = {
  "OpenAI Scoped Key": [48, Infinity], "Cerebras Key": [44, 68], "Google OAuth Client Secret": [27, 35], "Stripe Restricted Key": [28, 255], "Stripe Webhook Secret": [38, 70],
  "Slack App Token": [72, 161], "Supabase Service Key": [0, Infinity],
};

/** Text that is nearly a key of this exact format and is none, made out of its
 *  keys: words for a body, too short, too long, inside a longer word, with a character from
 *  outside its alphabet, under a prefix that is not quite the vendor's. An
 *  entry that takes one has lost a bound. */
export function nearMissesOf(keys: readonly string[], name: string): Record<string, string[]> {
  const [first] = keys;
  let prefix = 0;
  while (prefix < first.length && keys.every((k) => k[prefix] === first[prefix])) prefix++;
  const alphabet = new Set(keys.flatMap((k) => [...k.slice(prefix)]));
  const [shortest, longest] = LENGTHS[name] ?? [first.length, first.length];
  const strange = [..."zZgG0189_-.!"].filter((c) => !alphabet.has(c));
  const has = (kind: RegExp) => [...alphabet].some((c) => kind.test(c));
  const phrase = "PacificRegionalLogisticsStreamingHandlerFactory";
  const words = [...(has(/[a-z]/) ? (has(/[A-Z]/) ? phrase : phrase.toLowerCase()) : phrase.toUpperCase())];
  const early = prefix + Math.max(1, Math.floor((shortest - prefix) / 2));
  return {
    "too short": shortest === 0 ? [] : keys.map((k) => k.slice(0, shortest - 1)),
    "too long": longest === Infinity ? [] : keys.map((k) => (k + k.slice(-20).repeat(longest)).slice(0, longest + 1)),
    // `gsk_` and a function's name, as long as a key.
    "words for a body": words.some((c) => !alphabet.has(c)) ? [] : [first.slice(0, prefix) + words.join("").repeat(9).slice(0, Math.max(shortest, first.length) - prefix)],
    "at the end of a word": keys.map((k) => `ta${k}`),
    "a strange character in it": keys.flatMap((k) => strange.map((c) => k.slice(0, early) + c + k.slice(early + 1))),
    "another prefix": keys.flatMap((k) => [k.slice(1), k[0] === k[0].toLowerCase() ? k[0].toUpperCase() + k.slice(1) : k[0].toLowerCase() + k.slice(1)]),
  };
}

/** Values a person or a program puts under a label, by how they look. */
export function valuesByTexture(seed: number): Record<string, () => string> {
  const next = seeded(seed);
  const of = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  const WORDS = "Tiger Garden Correct Horse Battery Summer River Copper Violet Anchor Meadow Falcon Harbor Winter Saddle Lantern".split(" ");
  const words = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(next() * WORDS.length)]);
  return {
    "random letters and digits": () => of(BASE62, 24),
    "random letters": () => of(LETTERS, 24),
    "random base64url": () => of(URL64, 32),
    "random with dots": () => `${of(BASE62, 8)}.${of(BASE62, 8)}.${of(BASE62, 8)}`,
    "random with brackets": () => `${of(BASE62, 7)}${of(")]}>", 1)}${of("([{<", 1)}${of(BASE62, 9)}`,
    "random with punctuation": () => of(`${BASE62}!#$%^&*()_+-=[]{}|;:.?/<>`, 20),
    "a first character that code has": () => `${of(":/(<%{", 1)}${of(BASE62, 18)}`,
    "words with dots, a digit and a mark": () => `${words(2).join(".")}${of(DIGITS, 1)}${of("!?", 1)}`,
    "words with dots and a mark": () => `${words(3).join(".")}${of("!?;", 1)}`,
    "words and digits": () => `${words(3).join("")}${of(DIGITS, 2)}`,
    "words run together": () => words(3).join(""),
    "words with hyphens": () => words(3).join("-"),
  };
}
