// What excuses a value under a credential's name: every kind of value, in every
// surrounding, under every kind of name, against what 8fc52b645 excused. A value
// excused now and not then belongs to an excuse of the module's list, in a
// surrounding this table gives it; any other fails, and so does a row that
// nothing uses. What looks like a secret and is none of these is never excused.
import { describe, expect, it } from "vitest";
import { catalogMatches, CREDENTIAL_PATTERNS } from "./credential-patterns.js";
import { EXCUSES, excuseOf, type MatchInContext } from "./names-not-values.js";

let state = 77;
const next = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)];
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const LETTERS = LOWER + LOWER.toUpperCase();
const BASE62 = `${LETTERS}0123456789`;
const of = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
const WORDS = "Tiger Garden Correct Horse Battery Summer River Copper Violet Anchor Meadow Falcon Harbor Winter Saddle Lantern Dragon Sunshine".split(" ");
const words = (n: number) => Array.from({ length: n }, () => pick(WORDS));
const NOUN = ["Controller", "Client", "Service", "Handler", "Config", "Store", "Provider", "Source"];
const CREDENTIAL = ["Secret", "Token", "Password", "Cookie", "Credential", "ApiKey"];

/** Values that may be somebody's secret, however much like code they look. */
const VALUES: Record<string, () => string> = {
  "random": () => of(BASE62, 20), "random letters": () => of(LETTERS, 24), "random with marks": () => of(`${BASE62}!#$%^&*()_+-=[]{}|;:.?/<>`, 20), "random after a sign": () => pick([..."([{<:/$%`"]) + of(BASE62, 14), "random before a sign": () => of(BASE62, 14) + pick([")", "]", "}", ";", ");", "?", "!", "}=x;"]),
  "words": () => words(3).join(""), "words and digits": () => words(3).join("") + of("0123456789", 2), "words with dots": () => `${words(2).join(".")}${of("0123456789", 1)}${pick(["!", "?", ";", ""])}`, "words with marks": () => words(3).join(pick(["?.", "!."])), "words with a credential's": () => [...words(2), pick(CREDENTIAL)].toSorted(() => next() - 0.5).join(""), "words with a code noun": () => words(2).join("") + pick(NOUN), "lower words": () => words(3).join("-").toLowerCase(), "snake words": () => words(3).join("_").toLowerCase(),
  "a generic type": () => `${pick(["Map", "Set", "Pick", "Record", ...WORDS])}<${words(2).join("")}${pick(["", "3", ">"])}`, "a cut regex": () => pick(["/^", "/["]) + of(BASE62, 12), "a paren and a path": () => `(${words(2).join(".")}${of("0123456789", 1)}`, "a call": () => `${words(2).join("")}(${of(BASE62, 6)})`, "a badge's token": () => `${of(BASE62, 10)})](https://${pick(WORDS)}`, "destructured": () => `${of(LOWER, 1)}}=${of(LOWER, 1)};${of(BASE62, 10)}`, "double colon": () => `:${pick(WORDS)}(${of(BASE62, 6)}`,
  "percent": () => `%${of(LOWER.toUpperCase(), 10)}%`, "percent encoded": () => `%4${of(BASE62, 13)}`, "in angle brackets": () => `<${of(BASE62, 12)}>`, "an angle bracket and more": () => `<${pick(WORDS)}>${of(BASE62, 8)}`, "a cut reference": () => `${pick(["{{resolve:", "${", "&#36;{"])}${pick(WORDS)}${of(BASE62, 6)}`, "a reference in other text": () => pick([`\`tiger\${x}${of(BASE62, 6)}`, `\`tiger\${x}${of(BASE62, 6)}\``, `\${x}${of(BASE62, 8)}`]), "a cut interpolation": () => `\`${of(BASE62, 9)}\${${of(BASE62, 4)}`,
  // What the excuses are for.
  "blank": () => pick(["<your-token>", "<SecretName>", "<github-token>", "<participant_auth_token>"]), "type": () => pick(["Record<string", "ReadonlyArray<string", "IGetToken<Value>", "Extract<AuthKind"]), "regex": () => pick(["/^(Expo|Native)Token$/;", "/[a-z]+:\\/\\/x/i;"]), "cast": () => pick(["(message.params", "(answer.error"]), "credential path": () => pick(["r?.credential", "config.apiKey!", "account?.apiKey;", "env.TOKEN?.trim();"]), "own name": () => pick(["clientSecret", "client_secret", "accessToken", "access_token"]), "secret:": () => pick(["GITHUB_TOKEN}", "([A-Z0-9_]+)\\}/g"]), "method": () => ".length).toUpperCase();", "resolve": () => "{{resolve:secretsmanager:prod/db:SecretString:x}}", "whole template": () => `\`${pick(WORDS)}-\${id}\``,
};
const NAMES = ["password", "DB_PASSWORD", "db.password", "passphrase", "secret", "client_secret", "clientSecret", "token", "accessToken", "API_TOKEN", "api_key", "authorization", "credential", "cookie", "isCredential"];
const PLACES: Record<string, (n: string, v: string) => string> = {
  "=": (n, v) => `${n}=${v}`, ": ": (n, v) => `  ${n}: ${v}\n  user: app`, "= ": (n, v) => `${n} = ${v}`, "{ : , }": (n, v) => `{ ${n}: ${v}, x: 1 }`, "{ : }": (n, v) => `{ ${n}: ${v} }`, "f(= ,)": (n, v) => `f(${n}=${v}, y)`, "login(=)": (n, v) => `login(${n}=${v})`, "=;": (n, v) => `Server=x;${n}=${v};Encrypt=true`, "url": (n, v) => `https://h.example/cb?${n}=${v}`, "url &": (n, v) => `https://h.example/cb?${n}=${v}&b=1`, "link": (n, v) => `[a](https://h.example/cb?${n}=${v})`, "flag": (n, v) => `mysql --${n}=${v} -u app`,
  "\"": (n, v) => `${n}="${v}"`, "'": (n, v) => `${n}: '${v}'`, "json": (n, v) => `{"${n}":"${v}"}`, "`": (n, v) => `${n}: \`${v}\``, "const \"": (n, v) => `const ${n} = "${v}";`,
  "use … in a sentence": (n, v) => `use ${n}: ${v}, then sign in`, "type … in a sentence": (n, v) => `type the ${n}: ${v} | app`,
  "const": (n, v) => `const ${n} = ${v};`, "const type": (n, v) => `const ${n}: ${v}, string> = {};`, "const as": (n, v) => `const ${n} = ${v} as X;`, "= ??": (n, v) => `  ${n} = ${v} ?? "";`, "= ||": (n, v) => `${n} = ${v} || x`, "parameter": (n, v) => `run(id: string, ${n}: ${v}): void`, "generic parameter": (n, v) => `read<T>(${n}: ${v}, at: number)`, "member": (n, v) => `  ${n}: ${v};`, "badge": (n, v) => `[![b](https://b.example/x.svg?${n}=${v})](https://b.example/y)`, "pairs": (n, v) => `let{parser:r,${n}:${v}`, "${secret:": (n, v) => `Bearer \${${n}:${v}`, "in a string": (n, v) => `kind.slice('${n}:'${v}`,
  "inline type": (n, v) => `  | { ok: true; ${n}: ${v} }`, "object type": (n, v) => `read(): Promise<A & { ${n}: ${v} }>`, "typed members": (n, v) => `  a: { at: number; ${n}: ${v} }`, "logged record": (n, v) => `a { ok: true; ${n}: ${v} }`,
};

/** What 8fc52b645 took for a name or a stand-in, by the value alone. */
function excusedBefore(value: string): boolean {
  const env = "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+";
  const segment = `(?:${env}|[A-Za-z_$][A-Za-z_$]{0,29}[0-9]{0,3})`;
  const names = [/^\$\{/, /^\{\{\s*[\w.-]+\s*\}\}$/, /^\$[A-Za-z_]\w*$/, /^[A-Za-z_$][\w$.]*[([]/, new RegExp(`^${segment}(?:\\.${segment})+$`), new RegExp(`^${env}$`)];
  const unquoted = value.replace(/^`/, "");
  const placeholder = value.replace(/^["'`]|["'`;)}\]]+$/g, "");
  return names.some((re) => re.test(unquoted) || re.test(unquoted.replace(/[`;)}\]]+$/, ""))) || (/^[a-z]+(?:[-_][a-z]+)+$/.test(placeholder) && /(?:^|[-_])(?:demo|test|testing|example|dummy|fake|placeholder|sample|changeme|your|replace|xxx+|change[-_]me)(?:[-_]|$)/.test(placeholder));
}

const EVERYWHERE = Object.keys(PLACES);
/** Where each excuse of the list may hold for a value 8fc52b645 took. */
const NEW: Record<string, readonly string[]> = {
  "secret reference": ["${secret:"],
  "typed or assigned identifier": ["use … in a sentence", "type … in a sentence", "const", "const type", "const as", "= ??", "= ||", "parameter", "generic parameter", "member"],
  "type in a declaration, password": ["const type", "parameter", "generic parameter"],
  "type in a declaration": ["const type", "parameter", "generic parameter"],
  "cast or choice in a declaration": ["const as"],
  "badge": ["badge"],
  "member of an inline type": ["inline type", "object type", "typed members"],
  "destructuring": ["pairs"],
  "module path": ["pairs", "${secret:"],
  "percent variable, password": EVERYWHERE.filter((p) => !["=;", "url &", "json", "`", "parameter", "badge"].includes(p)),
  "percent variable": EVERYWHERE.filter((p) => !["=;", "url &", "json", "`", "parameter", "badge"].includes(p)),
  "words in angle brackets": EVERYWHERE.filter((p) => !["=;", "url &", "json", "`", "badge"].includes(p)),
  "template literal in a declaration": ["use … in a sentence", "type … in a sentence", "const", "const type", "const as", "parameter", "generic parameter"],
  "words in angle brackets, password": EVERYWHERE.filter((p) => !["=;", "url &", "json", "`", "badge"].includes(p)),
  "regex in a declaration": ["const", "const as"],
  "optional path in code": ["use … in a sentence", "type … in a sentence", "const", "const type", "const as", "= ??", "= ||", "parameter", "generic parameter"],
  "same name again": EVERYWHERE.filter((p) => !["=;", "url &", "\"", "'", "json", "`", "const \"", "badge", "in a string"].includes(p)),
  "argument by a credential's name": ["f(= ,)", "login(=)", "link", "parameter", "generic parameter"],
  "a label inside a string": ["in a string"],
  "cloud reference, password": EVERYWHERE.filter((p) => !["=;", "url &", "json", "`", "parameter", "badge"].includes(p)),
  "cloud reference": EVERYWHERE.filter((p) => !["=;", "url &", "json", "`", "parameter", "badge"].includes(p)),
};
/** Values nobody would call code, that an excuse takes all the same: a cost. */
const PLAIN_EXCUSED: Record<string, string> = {
  "random after a sign": "secret reference",
  "a badge's token": "badge",
  "in angle brackets": "words in angle brackets",
  "a reference in other text": "template literal in a declaration",
};

describe("what excuses a value under a credential's name", () => {
  const label = CREDENTIAL_PATTERNS.find((p) => p.anyValue)!;
  /** By the excuse, and apart for a password's name, where fewer hold. */
  const seen = new Map<string, Set<string>>();
  const excusedKinds = new Map<string, Set<string>>();
  const wrong: string[] = [];
  let tried = 0;
  for (const [kind, make] of Object.entries(VALUES)) for (const [place, put] of Object.entries(PLACES)) for (const name of NAMES) for (let i = 0; i < 6; i++) {
    const text = put(name, make());
    const look = (match: MatchInContext) => {
      tried++;
      const excuse = excuseOf(match);
      if (!excuse || excusedBefore(match.value)) return false;
      excusedKinds.set(kind, (excusedKinds.get(kind) ?? new Set()).add(excuse.name));
      const row = /pass/i.test(name) ? `${excuse.name}, password` : excuse.name;
      seen.set(row, (seen.get(row) ?? new Set()).add(place));
      if (!NEW[row]?.includes(place)) wrong.push(`${row} | ${place} | ${kind}: ${text}`);
      return false;
    };
    for (const _ of catalogMatches({ ...label, standIn: undefined, namesNotValue: look }, text)) void _;
  }

  it("holds only where its row says", () => {
    expect(tried).toBeGreaterThan(60_000);
    expect(wrong.slice(0, 20)).toEqual([]);
  });

  it("has no row or place that nothing uses, and each names an excuse", () => {
    expect(Object.fromEntries([...seen].map(([name, places]) => [name, EVERYWHERE.filter((p) => places.has(p))]))).toEqual(NEW);
    expect(Object.keys(NEW).filter((name) => !EXCUSES.some((e) => e.name === name.replace(", password", "")))).toEqual([]);
  });

  it("takes nothing that is random, nor words that say nothing of code", () => {
    const plain = ["random", "random letters", "random with marks", "random after a sign", "random before a sign", "words", "words and digits", "words with dots", "lower words", "a cut regex", "a call", "a badge's token", "percent encoded", "in angle brackets", "an angle bracket and more", "a cut interpolation", "a cut reference", "a reference in other text"];
    expect(plain.filter((kind) => !(kind in VALUES))).toEqual([]);
    expect([...excusedKinds].filter(([kind]) => plain.includes(kind)).map(([kind, by]) => `${kind}: ${[...by].join()}`)).toEqual(Object.entries(PLAIN_EXCUSED).map(([kind, by]) => `${kind}: ${by}`));
  });

  it("a password is excused by a whole reference, not by a piece of one or one in other text", () => {
    const excused = (text: string) => { let by: string | undefined; for (const _ of catalogMatches({ ...label, standIn: undefined, namesNotValue: (m) => { by = excuseOf(m)?.name; return false; } }, text)) void _; return by; };
    for (const value of ["{{resolve:TigerGarden22", "`tiger${x}garden9`", "Tiger${x}Garden99", "${TigerGarden22", "${x}TigerGarden", "`${x}TigerGarden`"]) for (const name of ["password", "DB_PASSWORD"]) expect(excused(`${name}=${value}`), value).toBeUndefined();
    for (const text of ["use password: Tiger<Garden, then sign in", "for staging the password: Tiger<Garden | app", "return visitors, password: Tiger<Garden, thanks"]) expect(excused(text), text).toBeUndefined();
    for (const value of ["${DB_PASSWORD}", "`${account.pass}`", "${USER_NAME}:${USER_PASS}", "${DB_PASSWORD:-a default}", "${this.readSecret(\"db\", 1)}", "{{resolve:secretsmanager:prod/db:SecretString:password}}"]) expect(excused(`password: ${value}`), value).toBeDefined();
  });

  it("every excuse says why", () => {
    for (const { name, why } of EXCUSES) expect(why.length, name).toBeGreaterThan(20);
  });
});
