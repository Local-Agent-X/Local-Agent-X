// A command's output with the credentials of the files it read hidden where
// they stand, and every other byte as printed. Which values are credentials,
// and what is proven of each, is security/secrets/
// env-credentials.ts; this finds them.
//
//  - A strong one is hidden wherever it stands, as written, JSON-escaped or
//    percent-encoded. One that is a credential for certain (`remember`) is
//    also remembered (known-secrets.ts envSecretSource and sessionOutputSource); one that only looks
//    random is hidden in this output and nothing more.
//  - A weak one is also a word or a count: with `POSTGRES_PASSWORD=postgres`,
//    `psql -l` lists a database and an owner of that name. It is hidden only
//    where the output shows the assignment (`NAME=value`, `NAME: value`,
//    `"NAME": "value"`, a table's row, `:value@` in an address). A command that
//    prints the file itself (`cut -d= -f2 .env`) shows values with no name, so
//    there one alone on a line is a value too.

import {
  ENV_VALUE_MASK, envSecretEvidence, hasSecretEffect, nameHoldsCredential, registerRedactedSecretValue, type EnvCredential, type EnvSecret,
} from "../security/secrets/index.js";
import { MIN_PIECE, Pieces } from "./text-pieces.js";

const PEM_EDGE = /^-----(?:BEGIN|END) /;
/** What a value stands after: `NAME=`, `NAME: `, `"NAME":"`, `NAME => `, `| NAME | `, `NAME   `. */
const NAMED = /(?<![\w.-])([A-Za-z_][\w.-]*)["']?(?:[ \t]*(?:=>|[=:|])[ \t]*|[ \t]{2,})["'`]?/g;
const USERINFO = /:([^\s:@/"']{1,256})@/g;
const WORD = /[^\s"'`,;|()[\]{}<>]+/g;
const isWord = (value: string): boolean => /^(?:[A-Za-z]+|\d+)$/.test(value);

interface Hidden { start: number; end: number; name: string; secret?: Known }
/** `within`: the other secrets its text holds, a private key's lines. */
interface Known { name: string; text: string; from: Set<string>; remembered: boolean; within: readonly string[] }

/** `from`: the source it is remembered under (known-secrets.ts). */
export interface FileCredential { credential: EnvCredential; from: string }

/** `text` percent-encoded and decoded; neither for a lone surrogate or a stray `%`. */
function percentForms(text: string): string[] {
  const forms: string[] = [];
  for (const form of [encodeURIComponent, decodeURIComponent]) try { forms.push(form(text)); } catch { /* it has no such form */ }
  return forms;
}

/** Is it kept hidden after this output? */
export const isRemembered = (secret: EnvSecret): boolean => hasSecretEffect(envSecretEvidence(secret), "remember:env-file");

export class EnvMask {
  private readonly anywhere = new Pieces();
  private readonly known = new Map<string, Known>();
  private readonly weakOf = new Map<string, Set<string>>();
  /** Weak values with a separator in them, by name, and how long they are: a
   *  lookup for each length there is, however many values a name was given. */
  private readonly spacedOf = new Map<string, { values: Set<string>; lengths: Set<number> }>();
  private readonly weak = new Map<string, string>();
  /** Short last lines of values over several (`Ab==`). */
  private readonly tails = new Set<string>();
  private readonly found = new Set<string>();
  private readonly hid = new Set<Known>();

  /** `printed`: the command shows the text of the files, rather than using them. */
  constructor(credentials: readonly FileCredential[], private readonly printed: boolean) {
    for (const { credential, from } of credentials) {
      for (const secret of credential.secrets) {
        if (!hasSecretEffect(envSecretEvidence(secret), "hide:output")) continue;
        const { text, strong } = secret;
        const within = credential.secrets.filter((s) => isRemembered(s) && s.text !== text && text.includes(s.text)).map((s) => s.text);
        if (strong) this.addStrong(credential.name, text, from, isRemembered(secret), within);
        else this.addWeak(credential.name, text);
      }
    }
  }

  private addWeak(name: string, text: string): void {
    this.weak.set(text, name);
    this.weakOf.set(name, (this.weakOf.get(name) ?? new Set<string>()).add(text));
    if (!/[\s,;|}]/.test(text)) return;
    const spaced = this.spacedOf.get(name) ?? { values: new Set<string>(), lengths: new Set<number>() };
    spaced.values.add(text);
    spaced.lengths.add(text.length);
    this.spacedOf.set(name, spaced);
  }

  private addStrong(name: string, text: string, from: string, remembered: boolean, within: readonly string[]): void {
    const lines = text.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l !== "" && !PEM_EDGE.test(l));
    for (const form of new Set([text, JSON.stringify(text).slice(1, -1), ...percentForms(text), ...lines])) {
      const piece = form.trim();
      if (piece.length >= MIN_PIECE) {
        this.anywhere.add(piece);
        // Two files may hold it, and one of them may drop it later.
        const other = this.known.get(piece);
        this.known.set(piece, { name, text, from: new Set([...(other?.from ?? []), from]), remembered: remembered || other?.remembered === true, within });
      } else if (lines.length > 1) this.tails.add(piece);
    }
  }

  private hiddenIn(text: string): Hidden[] {
    const hidden: Hidden[] = [];
    for (const { start, end } of this.anywhere.stretches(text)) {
      const secret = this.known.get(text.slice(start, end));
      hidden.push({ start, end, name: secret?.name ?? "", secret });
    }
    if (this.weak.size > 0) this.weakIn(text, hidden);
    if (this.tails.size > 0) this.tailsIn(text, hidden);
    return hidden.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  private spacedAt(name: string, text: string, start: number): string | undefined {
    const spaced = this.spacedOf.get(name);
    for (const length of spaced?.lengths ?? []) {
      const here = text.slice(start, start + length);
      if (spaced!.values.has(here)) return here;
    }
    return undefined;
  }

  private weakIn(text: string, hidden: Hidden[]): void {
    for (const m of text.matchAll(NAMED)) {
      // `MY_DB_PASS=…` prints the same value under a name of its own.
      const own = this.weakOf.get(m[1]) ?? (nameHoldsCredential(m[1]) ? this.weak : null);
      if (!own) continue;
      const start = m.index + m[0].length;
      const next = /^[^\s"'`,;|}]{1,512}/.exec(text.slice(start, start + 512))?.[0];
      const value = next !== undefined && own.has(next) ? next : this.spacedAt(m[1], text, start);
      if (value !== undefined) hidden.push({ start, end: start + value.length, name: m[1] });
    }
    for (const m of text.matchAll(USERINFO)) {
      const name = this.weak.get(m[1]);
      if (name !== undefined) hidden.push({ start: m.index + 1, end: m.index + 1 + m[1].length, name });
    }
    if (this.printed) this.weakAlone(text, hidden);
  }

  /** Values with no name beside them, in the text of the file itself. */
  private weakAlone(text: string, hidden: Hidden[]): void {
    let at = 0;
    for (const line of text.split("\n")) {
      const body = line.trim();
      const start = at + line.indexOf(body);
      const name = this.weak.get(body);
      if (name !== undefined && body !== "") hidden.push({ start, end: start + body.length, name });
      else for (const m of line.matchAll(WORD)) {
        const its = isWord(m[0]) ? undefined : this.weak.get(m[0]);
        if (its !== undefined) hidden.push({ start: at + m.index, end: at + m.index + m[0].length, name: its });
      }
      at += line.length + 1;
    }
  }

  private tailsIn(text: string, hidden: Hidden[]): void {
    const masked = new Set(hidden.map((h) => text.lastIndexOf("\n", h.end - 1) + 1));
    let at = 0;
    let before = false;
    for (const line of text.split("\n")) {
      const body = line.replace(/^[+-]/, "").trim();
      const start = at + line.indexOf(body);
      if (before && body !== "" && this.tails.has(body)) hidden.push({ start, end: start + body.length, name: "" });
      before = masked.has(at);
      at += line.length + 1;
    }
  }

  /** `text` with each credential masked where it stands and nothing else changed. */
  mask(text: string): string {
    let out = "";
    let done = 0;
    for (const { start, end, name, secret } of this.hiddenIn(text)) {
      if (start < done || text.slice(start, end) === ENV_VALUE_MASK) continue;
      out += text.slice(done, start) + ENV_VALUE_MASK;
      done = end;
      if (name) this.found.add(name);
      if (secret) this.hid.add(secret);
    }
    return done === 0 ? text : out + text.slice(done);
  }

  /** How many credentials were hidden. */
  get count(): number {
    return this.found.size;
  }

  /** Remember those hidden that are credentials for certain: the model never saw
   *  them, and they are as secret in the next result. */
  register(): void {
    for (const secret of this.hid) {
      if (secret.remembered) for (const from of secret.from) for (const text of [secret.text, ...secret.within]) registerRedactedSecretValue(text, from);
    }
  }

  /** What the model is told, or null when nothing was masked. */
  note(): string | null {
    if (this.found.size === 0) return null;
    return `[masked as ${ENV_VALUE_MASK}: the value${this.found.size === 1 ? "" : "s"} of ${[...this.found].join(", ")}, from a credential file this command read. ` +
      "Everything else is as printed. To use one, let the program load the file itself; a {{NAME}} placeholder in http_request, or secret_env, uses one the vault holds.]";
  }
}
