// What a dotenv file says: each assignment, live or commented out, with where
// its value stands, and for each line of the file whether any of it is a value.
//
// Read as the `dotenv` package reads one, because that is what loads the file:
// `NAME=value` or `NAME: value` after an optional `export`; a value in single,
// double or back quotes runs over lines to its closing quote, which only a
// comment may follow; a quote that never closes is an ordinary character; `#`
// ends an unquoted value; CRLF, LF and a lone CR all end a line. A `\` at a
// line's end continues nothing.
//
// Two readings are wider than dotenv's, both toward hiding. A private key
// pasted without quotes runs to its END line, and a commented-out quoted value
// runs over the comment lines under it. And a line that is none of these (what
// follows a quote that never closes, a key on a line of its own) is a value
// with no name: dotenv ignores it, so hiding it loses nothing a reader needs.
//
// One pass, linear in the text: a look ahead for a closing quote stops at the
// next line holding that quote, which every line that opens one does.

import { isPlaceholderValue, namesEnvCredential, redact } from "./credential-patterns.js";
import { knownKeyFormatSpans } from "./known-key-formats.js";

/** What stands where a value was. */
export const ENV_VALUE_MASK = "<set>";

export interface EnvAssignment {
  name: string;
  /** The value as dotenv loads it: quotes and an unquoted value's comment gone,
   *  `\n` and `\r` in double quotes expanded. */
  value: string;
  /** Where the value is written, quotes included: offsets into the text. */
  start: number;
  end: number;
  /** Written in a comment, so nothing loads it. */
  commented: boolean;
}

/** A password in an address: `postgres://app:pw@host`, `redis://:pw@host`. */
const PASSWORD_IN_URL = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s@/]+@/i;
/** A value that switches something, or takes another variable's. */
const NOT_ITSELF_A_VALUE = /^(?:true|false|yes|no|on|off|null|none|\$\{[^}]+\})$/i;

/**
 * Does this assignment hold a credential, by its facts: its name is a
 * credential's, or its value is a vendor's exact key format or an address with
 * a password in it. `NODE_ENV=development`, `PORT`, a localhost address and a
 * stand-in (`your_key_here`) are settings.
 */
export function isEnvCredential({ name, value }: Pick<EnvAssignment, "name" | "value">): boolean {
  if (value === "" || NOT_ITSELF_A_VALUE.test(value) || isPlaceholderValue(value)) return false;
  return namesEnvCredential(name) || PASSWORD_IN_URL.test(value) || value.includes("-----BEGIN ") || knownKeyFormatSpans(value).length > 0;
}

export interface EnvLine {
  text: string;
  /** The line with every value masked, names and comments kept. */
  shown: string;
  /** `value`: a later line of a value over several, or one that names nothing. */
  kind: "assignment" | "value" | "comment" | "blank";
}

export interface EnvFile { assignments: EnvAssignment[]; lines: EnvLine[] }

const LINE_END = /\r\n|\n|\r/g;
const HEAD = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:(?=\s))/;
const EXPORT_ONLY = /^\s*export\s+[\w.-]+\s*$/;
const isNameChar = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45 || code === 46;

/** The first `NAME=` anywhere on a line, after whatever stands before it: a
 *  comment's `#`, or what a tool printed there (`12\t`, `path:12:`). Read back
 *  from each `=`: a pattern that may start anywhere rescans a long line. */
export function assignmentIn(line: string): { name: string; valueAt: number } | null {
  for (let eq = line.indexOf("="); eq !== -1; eq = line.indexOf("=", eq + 1)) {
    let end = eq;
    while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
    let at = end;
    while (at > 0 && isNameChar(line.charCodeAt(at - 1))) at--;
    while (at < end && !/[A-Za-z_]/.test(line[at])) at++;
    if (at < end) return { name: line.slice(at, end), valueAt: eq + 1 };
  }
  return null;
}

/** Index of the first `quote` in `text` from `from` with no backslash before it, or -1. */
function closing(text: string, quote: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

const endsValue = (rest: string): boolean => /^\s*(?:#|$)/.test(rest);

/** A value's last line, and the column just past it there; `quoted` when its quotes close. */
export interface ValueEnd { line: number; column: number; quoted: boolean }

/** Follows values over the lines of one text. */
export class ValueReader {
  private noPemEnd = false;
  constructor(private readonly lines: readonly string[]) {}

  /** Where the value starting at `column` of line `at` ends. */
  endOf(at: number, column: number): ValueEnd {
    const line = this.lines[at];
    const first = column + (/^\s*/.exec(line.slice(column))![0].length);
    const quote = line[first];
    const inComment = line.slice(0, column).includes("#");
    if (quote === '"' || quote === "'" || quote === "`") {
      const close = this.quoteEnd(at, first, quote, inComment);
      if (close) return close;
    }
    if (line.indexOf("-----BEGIN ", first) !== -1 && line.indexOf("-----END ", first) === -1) {
      const end = this.pemEnd(at + 1);
      if (end !== -1) return { line: end, column: this.lines[end].length, quoted: false };
    }
    const comment = line.indexOf("#", first);
    return { line: at, column: line.slice(0, comment === -1 ? undefined : comment).trimEnd().length, quoted: false };
  }

  private quoteEnd(at: number, open: number, quote: string, inComment: boolean): ValueEnd | null {
    for (let i = at; i < this.lines.length; i++) {
      if (i > at && inComment && !this.lines[i].includes("#")) return null;
      const close = closing(this.lines[i], quote, i === at ? open + 1 : 0);
      if (close !== -1) return endsValue(this.lines[i].slice(close + 1)) ? { line: i, column: close + 1, quoted: true } : null;
    }
    return null;
  }

  private pemEnd(from: number): number {
    if (this.noPemEnd) return -1;
    for (let i = from; i < this.lines.length; i++) if (this.lines[i].includes("-----END ")) return i;
    this.noPemEnd = true;
    return -1;
  }
}

/** `line` with what follows `valueAt` masked; an empty value stays empty. */
export function maskFrom(line: string, valueAt: number): string {
  const rest = line.slice(valueAt);
  return rest.trim() === "" ? line : line.slice(0, valueAt) + /^\s*/.exec(rest)![0] + ENV_VALUE_MASK;
}

function loaded(written: string, quoted: boolean): string {
  if (!quoted) return written;
  const body = written.slice(1, -1);
  return written[0] === '"' ? body.replace(/\\n/g, "\n").replace(/\\r/g, "\r") : body;
}

/** The assignment a line of the file makes, or null. `afterValue`: the line
 *  above was a value with no name, whose base64 may end here in `==`. */
function assignmentOn(line: string, commented: boolean, afterValue: boolean): { name: string; valueAt: number } | null {
  if (commented) return assignmentIn(line);
  const m = HEAD.exec(line);
  if (!m || (afterValue && /^=*\s*$/.test(line.slice(m[0].length)))) return null;
  return { name: m[1], valueAt: m[0].length };
}

export function parseEnvFile(text: string): EnvFile {
  const starts = [0];
  const raw: string[] = [];
  for (const m of text.matchAll(LINE_END)) {
    raw.push(text.slice(starts[starts.length - 1], m.index));
    starts.push(m.index + m[0].length);
  }
  raw.push(text.slice(starts[starts.length - 1]));

  const reader = new ValueReader(raw);
  const assignments: EnvAssignment[] = [];
  const lines: EnvLine[] = [];
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (line.trim() === "") { lines.push({ text: line, shown: line, kind: "blank" }); continue; }
    const commented = /^\s*#/.test(line);
    const found = assignmentOn(line, commented, lines[i - 1]?.kind === "value");
    if (!found) {
      if (commented) lines.push({ text: line, shown: redact(line), kind: "comment" });
      else if (EXPORT_ONLY.test(line)) lines.push({ text: line, shown: line, kind: "comment" });
      else lines.push({ text: line, shown: ENV_VALUE_MASK, kind: "value" });
      continue;
    }
    const end = reader.endOf(i, found.valueAt);
    const start = starts[i] + found.valueAt + /^\s*/.exec(line.slice(found.valueAt))![0].length;
    const stop = Math.max(start, starts[end.line] + end.column);
    assignments.push({ name: found.name, value: loaded(text.slice(start, stop), end.quoted), start, end: stop, commented });
    const shown = maskFrom(line, found.valueAt);
    lines.push({ text: line, shown: commented ? redact(shown) : shown, kind: "assignment" });
    for (; i < end.line; i++) lines.push({ text: raw[i + 1], shown: ENV_VALUE_MASK, kind: "value" });
  }
  return { assignments, lines };
}
