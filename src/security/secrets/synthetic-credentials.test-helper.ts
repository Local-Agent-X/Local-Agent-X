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

/** Every shape a vendor's keys come in, one maker each, for each entry of the
 *  catalog that has a confirmed structure: each prefix, each length. */
export function shapesOfCredentials(seed: number): Record<string, ReadonlyArray<() => string>> {
  const next = seeded(seed);
  const of = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  const json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = (claims: object) => `${json({ alg: "HS256", typ: "JWT" })}.${json(claims)}.${of(URL64, 43)}`;
  const LOWER = `${DIGITS}${UPPER.toLowerCase()}`;
  const each = (prefixes: readonly string[], ...bodies: Array<() => string>) => prefixes.flatMap((p) => bodies.map((body) => () => p + body()));
  const b62 = (n: number) => () => of(BASE62, n);
  const url64 = (n: number) => () => of(URL64, n);
  const hex = (n: number) => () => of(HEX, n);
  const marked = (n: number) => () => `${of(URL64, n)}T3BlbkFJ${of(URL64, n)}`;
  const pem = (label: string) => () => `-----BEGIN ${label}-----\n${of(`${BASE62}+/`, 64)}\n-----END ${label}-----`;
  return {
    "OpenAI Scoped Key": [...each(["sk-proj-"], marked(74), url64(120), b62(48)), ...each(["sk-svcacct-", "sk-admin-"], marked(58), url64(120))],
    "OpenRouter Key": each(["sk-or-v1-"], hex(64)),
    "xAI API Key": each(["xai-"], () => of(`${BASE62}_`, 80), b62(80)),
    "Google API Key": each(["AIza"], url64(35)),
    "Cerebras Key": each(["csk-"], () => of(LOWER, 48)),
    "Groq Key": each(["gsk_"], b62(52)),
    "Hugging Face Token": each(["hf_"], () => of(LETTERS, 34)),
    "Perplexity Key": each(["pplx-"], b62(48)),
    "NVIDIA Key": each(["nvapi-"], url64(64)),
    "ElevenLabs Key": each(["sk_"], hex(48)),
    "Google OAuth Client Secret": each(["GOCSPX-"], url64(28)),
    "Slack App Token": [() => `xapp-1-A${of(UPPER + DIGITS, 10)}-${of(DIGITS, 13)}-${of(LOWER, 64)}`],
    "Stripe Restricted Key": each(["rk_live_", "rk_test_", "rk_prod_"], b62(24), b62(99)),
    "Stripe Webhook Secret": each(["whsec_"], b62(32)),
    "AWS Temporary Key": each(["ASIA"], () => of(BASE32, 16)),
    "Supabase Service Key": [() => jwt({ iss: "supabase", ref: of(LETTERS, 20), role: "service_role" })],
    "Anthropic API Key": each(["sk-ant-api03-", "sk-ant-admin01-", "sk-ant-oat01-", "sk-ant-ort01-", "sk-ant-sid01-"], () => `${of(URL64, 93)}AA`),
    "Stripe Live Key": each(["sk_live_"], b62(24), b62(99)),
    "Stripe Test Key": each(["sk_test_"], b62(24), b62(99)),
    "Sendgrid Key": [() => `SG.${of(URL64, 22)}.${of(URL64, 43)}`],
    "WooCommerce Consumer Key": each(["ck_"], hex(40)),
    "WooCommerce Consumer Secret": each(["cs_"], hex(40)),
    "Vercel Token": each(["vcp_", "vci_", "vca_", "vcr_", "vck_"], b62(56)),
    "npm Token": each(["npm_"], b62(36)),
    "Supabase Token": each(["sbp_"], hex(40)),
    "Local Agent X Peer Token": each(["laxpeer_"], url64(43)),
    "AWS Access Key": each(["AKIA"], () => of(BASE32, 16)),
    "GitHub PAT": each(["ghp_"], b62(36)),
    "GitHub Fine-grained PAT": [() => `github_pat_11${of(UPPER + DIGITS, 20)}_${of(BASE62, 59)}`],
    "GitHub OAuth": each(["gho_"], b62(36)),
    "GitHub App": [...each(["ghs_"], b62(36)), () => `ghs_${of(DIGITS, 7)}_${jwt({ iss: of(DIGITS, 7), exp: 1_800_000_000 })}`],
    "GitHub User-to-Server": each(["ghu_"], b62(36)),
    "GitHub Refresh Token": each(["ghr_"], b62(36)),
    "GitLab PAT": each(["glpat-"], url64(20)),
    "Slack Token": [() => `xoxb-${of(DIGITS, 12)}-${of(DIGITS, 13)}-${of(BASE62, 24)}`, ...each(["xoxp-", "xoxa-", "xoxs-"], () => `${of(DIGITS, 12)}-${of(DIGITS, 12)}-${of(DIGITS, 13)}-${of(HEX, 32)}`)],
    "Telegram Bot Token": [8, 9, 10].map((n) => () => `${of("123456789", n)}:AA${of(URL64, 33)}`),
    "Discord Token": [() => `${Buffer.from(`1${of(DIGITS, 17)}`).toString("base64")}.G${of(URL64, 5)}.${of(URL64, 38)}`],
    "Private Key (PEM)": ["PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PGP PRIVATE KEY BLOCK"].map(pem),
    JWT: [() => jwt({ sub: of(DIGITS, 10), iat: 1_800_000_000 })],
  };
}

/** One maker for each of those entries, which gives its shapes in turn. */
export function syntheticCredentials(seed: number): Record<string, () => string> {
  return Object.fromEntries(Object.entries(shapesOfCredentials(seed)).map(([name, shapes]) => {
    let turn = 0;
    return [name, () => shapes[turn++ % shapes.length]()];
  }));
}

// ── What is nearly a key ──
// Derived from the keys themselves, one for each way a pattern can be loosened,
// so a new entry has its near misses with its maker. What a vendor leaves open is
// written down here, with the reason; everything else is held to be fixed.

const ANY = Infinity;
/** How long each part of a key may be, where that is not one length: the parts
 *  that differ from key to key, in order. */
const PART_LENGTHS: Record<string, ReadonlyArray<readonly [shortest: number, longest: number]>> = {
  // With its marker, the parts around it are not measured; without, the whole is.
  "OpenAI Scoped Key": [[40, ANY]], "OpenAI Scoped Key, 2 parts": [[0, ANY], [0, ANY]],
  "Cerebras Key": [[40, 64]], "Google OAuth Client Secret": [[20, 28]], "Stripe Restricted Key": [[20, 247]], "Stripe Webhook Secret": [[32, 64]],
  "Slack App Token": [[7, 14], [9, 16], [40, 128]], "Slack Token": [[9, 14], [9, 14], [24, 64]], "Slack Token, 4 parts": [[9, 14], [9, 14], [9, 14], [24, 64]], "Telegram Bot Token": [[8, 10], [33, 33]],
  "Anthropic API Key": [[78, ANY]], "Stripe Live Key": [[24, ANY]], "Stripe Test Key": [[24, ANY]], "Vercel Token": [[40, ANY]],
};
/** Entries no near miss is made of, and why. Nor is one made of a shape with a
 *  JWT in it: any JSON in base64 will do there, of any length. */
const OPAQUE: Record<string, string> = {
  "Private Key (PEM)": "its two lines decide, not what is between",
  "Discord Token": "its first part is a number in base64, and its last is open",
};
/** Near misses an entry takes on purpose, and why. */
const TAKES: Record<string, Partial<Record<NearMiss, string>>> = {
  "OpenAI Scoped Key": { "a character changed that never changes": "with the marker spoilt it is a key without one", "written on to a word": "`_` and `-` may stand before it, and its end is open" },
  "Google API Key": { "in the middle of base64, more of it behind": "a `/` may follow a key in an address" },
  "Anthropic API Key": { "words for a body": "no name is 95 characters long" },
  "Stripe Live Key": { "a character its part never has": "no one length is confirmed, so what stands before it is taken" },
  "Stripe Test Key": { "a character its part never has": "no one length is confirmed, so what stands before it is taken" },
  "GitHub Fine-grained PAT": { "a character changed that never changes": "that it opens with 11 is not confirmed", "a character its part never has": "nor that capitals follow" },
  "OpenRouter Key": { "written on to a word": "`_` and `-` may stand before it" },
  "AWS Access Key": { "one character more or less": "what follows the twentieth is not seen: its evidence is told by the value" },
};
export type NearMiss = "one character more or less" | "a character changed that never changes" | "a character its part never has" | "written on to a word" | "in the middle of base64, more of it before" | "in the middle of base64, more of it behind" | "words for a body";

const KINDS = ["01", "89", "234567", "abcdef", "ghijklmnopqrstuvwxyz", "ABCDEF", "GHIJKLMNOPQRSTUVWXYZ", "-", "_"];
const kindOf = (c: string): string => KINDS.find((kind) => kind.includes(c)) ?? c;

/** The parts of keys of one shape that differ from key to key: where each
 *  starts and ends in them, and the kinds of character it has. */
function partsOf(keys: readonly string[]): Array<{ from: number; to: number; kinds: Set<string> }> {
  const parts: Array<{ from: number; to: number; kinds: Set<string> }> = [];
  for (let i = 0; i < keys[0].length; i++) {
    const kinds = new Set(keys.map((k) => kindOf(k[i])));
    if (kinds.size === 1 && keys.every((k) => k[i] === keys[0][i])) continue;
    const last = parts.at(-1);
    if (last?.to === i) { last.to++; for (const kind of kinds) last.kinds.add(kind); } else parts.push({ from: i, to: i + 1, kinds });
  }
  return parts;
}

/** A key with digits alone for its secret, where the vendor's has letters too:
 *  right in every bound a pattern has. Null for an entry with no such key. */
export function digitsForABody(shapes: ReadonlyArray<() => string>): string | null {
  const keys = Array.from({ length: 80 }, shapes[0]);
  if (keys.some((k) => k.length !== keys[0].length || k.includes(".eyJ"))) return null;
  const { from, to, kinds } = partsOf(keys).at(-1)!;
  if (!kinds.has("01") || kinds.size < 4) return null;
  return keys[0].slice(0, from) + "3141592653".repeat(20).slice(0, to - from) + keys[0].slice(to);
}

/** Keys of a length its vendor's entry takes beside the usual one, where a body
 *  that reads as words is left alone (`isKeyBody`). */
export function keysOfOtherLengths(seed: number): Record<string, () => string> {
  const next = seeded(seed);
  const of = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  return {
    "Google OAuth Client Secret": () => `GOCSPX-${of(URL64, 24)}`,
    "Stripe Restricted Key": () => `rk_live_${of(BASE62, 32)}`,
    "Stripe Webhook Secret": () => `whsec_${of(BASE62, 40)}`,
  };
}

/** Texts that are nearly a key and are none, for each shape of the entry's keys:
 *  a part one character short or long, a character of a kind its part never has,
 *  each constant character changed, the key written on to a word at either end
 *  (`exact` entries stand alone), and words of the right length. */
export function nearMissesOf(name: string, shapes: ReadonlyArray<() => string>, exact: boolean): Array<readonly [NearMiss, string]> {
  const out: Array<readonly [NearMiss, string]> = [];
  if (name in OPAQUE) return out;
  const samples = shapes.map((make) => Array.from({ length: 80 }, make)).filter((keys) => keys.every((k) => k.length === keys[0].length && !k.includes(".eyJ")));
  const opens = (keys: readonly string[]) => keys[0].slice(0, partsOf(keys)[0].from);
  const lastKinds = new Set(samples.flatMap((keys) => [...partsOf(keys).at(-1)!.kinds]));
  for (const keys of samples) {
    const parts = partsOf(keys);
    const [key] = keys;
    const lengths = PART_LENGTHS[`${name}, ${parts.length} parts`] ?? PART_LENGTHS[name] ?? parts.map((p) => [p.to - p.from, p.to - p.from] as const);
    parts.forEach(({ from, to, kinds }, at) => {
      const part = key.slice(from, to);
      const [shortest, longest] = lengths[at] ?? [part.length, part.length];
      const resized = (n: number) => key.slice(0, from) + part.repeat(Math.ceil(n / part.length)).slice(0, n) + key.slice(to);
      if (shortest > 0) out.push(["one character more or less", resized(shortest - 1)]);
      if (longest !== ANY) out.push(["one character more or less", resized(longest + 1)]);
      // The last part, the secret itself, has what it has in any shape.
      const has = at === parts.length - 1 ? lastKinds : kinds;
      const middle = (from + to) >> 1;
      for (const kind of KINDS) if (!has.has(kind)) out.push(["a character its part never has", key.slice(0, middle) + kind[0] + key.slice(middle + 1)]);
      // Of punctuation too. Right behind the prefix in the last part: what follows
      // is no key without it, where an open end would let half of one pass. Not in
      // a part of any length: a key may end before it.
      const at1 = at === parts.length - 1 ? from + 1 : middle;
      if (shortest > 0) for (const mark of ".~") out.push(["a character its part never has", key.slice(0, at1) + mark + key.slice(at1 + 1)]);
      if (at === 0) {
        const phrase = "PacificRegionalLogisticsStreamingHandlerFactory".repeat(9);
        const words = [...(!has.has("abcdef") ? phrase.toUpperCase() : has.has("ABCDEF") ? phrase : phrase.toLowerCase())];
        const fits = parts.length === 1 && words.every((c) => has.has(kindOf(c)));
        if (fits) out.push(["words for a body", key.slice(0, from) + words.join("").slice(0, part.length) + key.slice(to)]);
      }
    });
    const others = samples.map(opens);
    [...key].forEach((c, i) => {
      if (parts.some((p) => i >= p.from && i < p.to)) return;
      const next = String.fromCharCode(c.charCodeAt(0) + 1);
      const instead = /[a-z]/.test(c) ? [c.toUpperCase(), next] : /[A-Z]/.test(c) ? [c.toLowerCase(), next] : /\d/.test(c) ? ["x"] : ["~"];
      for (const other of instead) {
        const changed = key.slice(0, i) + other + key.slice(i + 1);
        if (!others.some((prefix) => changed.startsWith(prefix))) out.push(["a character changed that never changes", changed]);
      }
    });
    if (exact) {
      // Letters and digits alone, prefix and all, also stand in the middle of base64.
      const last = parts.at(-1)!;
      const oneLength = (lengths.at(-1)?.[1] ?? 0) === last.to - last.from;
      for (const c of "aZ9_-") {
        out.push(["written on to a word", c + key]);
        if (oneLength || !lastKinds.has(kindOf(c))) out.push(["written on to a word", key + c]);
      }
      if (!/[-_]/.test(opens(keys))) for (const c of "+/") out.push(["in the middle of base64, more of it before", c + key], ["in the middle of base64, more of it behind", key + c]);
    }
  }
  return out.filter(([how]) => TAKES[name]?.[how] === undefined);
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
