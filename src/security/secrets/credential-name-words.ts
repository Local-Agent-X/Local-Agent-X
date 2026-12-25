// What a variable's name says its value is, in a file of credentials: one table
// read by the LAST words of the name, and no pattern beside it.
//
// `password` and `secret` are the closed list. A value under one of them is
// remembered: hidden in every later result and refused in what leaves
// (env-credentials.ts). That locks an ordinary value out of every chat, and the
// reviews of 2026-12-25 found it done to `AUTH_PROVIDERS=google,github`,
// `EMAIL_SIGNATURE` and a coin's address, each time because a credential's word
// stood somewhere in the name. So only the last words count, after the
// qualifiers that say which one it is (`_PROD`, `_2`). A name this list lacks
// costs one later output; a name it has wrongly costs every chat.
//
// `mentions` is a name that has a credential's word and does not end in one
// (`AUTH_PROVIDERS`), or whose listed ending is another thing's by a vendor's
// own meaning (`TLS_SECRET` names a Kubernetes object, `CLIENT_TOKEN` ships in
// a browser): a value that looks random is hidden where it is shown, no more.

/** `password`: any value is one, `postgres` too. `secret`: any value but a
 *  switch, a number, an address or a path. `identifier`: the value is a thing's
 *  own name, random-looking and meant to be passed around. */
export type CredentialNameClass = "password" | "secret" | "mentions" | "identifier";

const TABLE: Readonly<Record<CredentialNameClass, string>> = {
  password: "password passwd passphrase passcode pass pwd pw pin",
  secret: `
    secret token api_key apikey secret_key private_key access_key signing_key signing_secret encryption_key auth_token client_secret webhook_secret
    master_key admin_key credential credentials cred creds bearer pat authorization mnemonic seed_phrase recovery_phrase totp_seed recovery_codes backup_codes`,
  // Read before the shorter ending they contain.
  mentions: `
    search_api_key only_api_key client_token mixpanel_token amplitude_api_key pull_secret tls_secret
    key auth nextauth salt pepper dsn hmac sign signing signature sig iv nonce seed totp otp license licence jwt cookie cert certificate encryption encrypt keys tokens secrets passwords`,
  identifier: `
    id ids sid sids kid address addr ref arn region bucket project org organization team tenant account channel pool scope scopes hash hasher program mint table image sha commit
    fingerprint digest checksum revision version email user username domain namespace cluster zone audience issuer realm
    cache_key sort_key primary_key partition_key idempotency_key foreign_key object_key row_key routing_key translation_key i18n_key sitemap_key`,
};

const BY_ENDING: ReadonlyMap<string, CredentialNameClass> = new Map(
  (Object.keys(TABLE) as CredentialNameClass[]).flatMap((cls) => TABLE[cls].trim().split(/\s+/).map((words) => [words, cls] as const)),
);
const LONGEST_ENDING = 3;

/** Which one of several it is: dropped from the end of a name before it is read. */
const QUALIFIERS: ReadonlySet<string> = new Set(
  "old new prod production dev development test testing staging stage live local base primary secondary previous prev current next backup".split(" "),
);
const NUMBERED = /^(?:v?\d+)$/;

/** Written on to what it belongs to: `PGPASSWORD`, `authtoken`. */
const JOINED = /(password|passwd|passphrase|secret|token|apikey)$/;

const CREDENTIAL_WORDS: ReadonlySet<string> = new Set([...BY_ENDING].filter(([words, cls]) => cls !== "identifier" && !words.includes("_")).map(([word]) => word));

function wordsOf(name: string): string[] {
  const words = name.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  while (words.length > 1 && (QUALIFIERS.has(words[words.length - 1]) || NUMBERED.test(words[words.length - 1]))) words.pop();
  // `PASSWORD2`, but not `i18n` or `K8S`.
  return words.map((w) => (/^[a-z]{3,}\d{1,2}$/.test(w) ? w.replace(/\d+$/, "") : w));
}

/** What a variable's name says its value is, or null when it says nothing. */
export function credentialNameClass(name: string): CredentialNameClass | null {
  const words = wordsOf(name);
  // A password's hash is the password to whoever can guess at it.
  if (words[words.length - 1] === "hash" && words.some((w) => BY_ENDING.get(w) === "password")) return "mentions";
  for (let n = Math.min(LONGEST_ENDING, words.length); n > 0; n--) {
    const cls = BY_ENDING.get(words.slice(-n).join("_"));
    if (cls) return cls;
  }
  const joined = JOINED.exec(words[words.length - 1] ?? "")?.[1];
  if (joined) return BY_ENDING.get(joined)!;
  return words.some((w) => CREDENTIAL_WORDS.has(w)) ? "mentions" : null;
}

/** Is the value a credential by its name alone: is the name on the closed list? */
export function nameHoldsCredential(name: string): boolean {
  const cls = credentialNameClass(name);
  return cls === "password" || cls === "secret";
}
