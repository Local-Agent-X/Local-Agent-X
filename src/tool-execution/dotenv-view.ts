// What the model is shown of a dotenv file, by the channel that printed it.
//
// A tool that opened the file by path (`read`, `grep`) prints the file's own
// lines, some or all of them: names are shown and values never are. A command
// that read it (`cat .env`, `. ./.env && npm test`) prints anything: only the
// file's credentials are hidden there, each where it stands, and every other
// byte is delivered. It is never withheld and never taints: with the
// credentials gone, what is left is the command's own output. A server saying
// `listening on http://localhost:3000 (development)` was withheld whole on
// 2026-12-25, because PORT and NODE_ENV are lines of the file too.
//
// Both judge what was printed against the file on disk, read by its own parser
// (security/secrets/env-file.ts), and not by how the text looks: a page of a
// file that opens halfway down a private key holds nothing that says so.

import { readFileSync, statSync } from "node:fs";
import { assignmentIn, ENV_VALUE_MASK, isEnvCredential, maskFrom, parseEnvFile, redact, ValueReader, type EnvAssignment, type EnvLine } from "../security/secrets/index.js";
import { withMetadata } from "../tools/result-helpers.js";
import type { ToolResult } from "../types.js";

const KEYS_ONLY_NOTE =
  "[values masked: this is a secrets file, so its keys are shown and its values never are. " +
  "list_secrets names what the vault holds; a {{NAME}} placeholder in http_request, or secret_env for a command, uses one.]";

/** Above this size a file is not read to judge an echo: taken as carried. */
const FILE_OVERLAP_CAP = 1 << 20;
/** No dotenv file is this large; one that is has no values to look for. */
const DOTENV_CAP = 1 << 24;
/** The shortest piece of a file that says a text carries it. */
const MIN_PIECE = 8;

function fileText(path: string, cap = DOTENV_CAP): string | null {
  try {
    return statSync(path).size > cap ? null : readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/** Pieces of a file, found in a text in one pass: filed under their first
 *  characters, then by length, so neither many pieces nor many that start
 *  alike multiply the cost. */
class Pieces {
  private readonly byHead = new Map<string, Map<number, Set<string>>>();

  add(piece: string): void {
    const p = piece.trim();
    if (p.length < MIN_PIECE) return;
    const head = p.slice(0, MIN_PIECE);
    const byLength = this.byHead.get(head) ?? new Map<number, Set<string>>();
    byLength.set(p.length, (byLength.get(p.length) ?? new Set<string>()).add(p));
    this.byHead.set(head, byLength);
  }

  isIn(text: string): boolean {
    return !this.stretches(text).next().done;
  }

  /** Where pieces stand in `text`, the longest at each place, none overlapping. */
  *stretches(text: string): Generator<{ start: number; end: number }> {
    if (this.byHead.size === 0) return;
    for (let i = 0; i + MIN_PIECE <= text.length; i++) {
      const byLength = this.byHead.get(text.slice(i, i + MIN_PIECE));
      if (!byLength) continue;
      let longest = 0;
      for (const [length, pieces] of byLength) if (length > longest && pieces.has(text.slice(i, i + length))) longest = length;
      if (longest === 0) continue;
      yield { start: i, end: i + longest };
      i += longest - 1;
    }
  }
}

/** Every value of a dotenv file, line by line, as written and as loaded. */
function addValues(pieces: Pieces, text: string): void {
  const file = parseEnvFile(text);
  for (const a of file.assignments) {
    for (const part of [...text.slice(a.start, a.end).split(/\\[nr]|[\r\n]+/), ...a.value.split(/[\r\n]+/)]) {
      pieces.add(part);
      pieces.add(part.trim().replace(/^["'`]|["'`]$/g, ""));
    }
  }
  for (const line of file.lines) if (line.kind === "value") pieces.add(line.text);
}

/** Does delivered `output` carry bytes of the file at `path`: one of its
 *  non-comment lines, or a value, of eight characters or more. A file this
 *  process cannot read gave the shell, which runs as this user, nothing to
 *  echo. */
export function outputCarriesFile(output: string, path: string): boolean {
  try {
    if (statSync(path).size > FILE_OVERLAP_CAP) return true;
  } catch {
    return false; // absent: no bytes to have echoed
  }
  const text = fileText(path, FILE_OVERLAP_CAP);
  if (text === null) return false;
  const pieces = new Pieces();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    pieces.add(line);
    const eq = line.indexOf("=");
    if (eq >= 0) pieces.add(line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  return pieces.isIn(output);
}

/** What a tool may print before a file's line: `12\t`, `path:12:`, `path-12-`,
 *  `path:`, or a diff's one-character margin. */
const PRINTED_BEFORE = /[:-]\d+[:-]|[:\t]/g;
const MAX_PREFIXES = 8;
/** `read`'s line number, kept in front of a hidden line. `grep`'s is not: its
 *  form (`-12-`) can stand inside a key, whose head would be kept with it. */
const LINE_NUMBER = /^\s*\d+\t/;
const GREP_NUMBER = /^.*?[:-]\d+[:-]/;

function* bodiesOf(line: string): Generator<number> {
  yield 0;
  if (/^[ +-]/.test(line)) yield 1;
  let tried = 0;
  for (const m of line.matchAll(PRINTED_BEFORE)) {
    yield m.index + m[0].length;
    if (++tried === MAX_PREFIXES) return;
  }
}

/** A tool's print of a dotenv file's own lines, masked. A numbered line that is
 *  not recognised is one of them too, and is hidden unless it is a name or a
 *  comment. */
class DotenvMask {
  masked = 0;
  private afterMask = false;
  private readonly known = new Map<string, EnvLine>();
  private readonly values = new Pieces();

  constructor(text: string) {
    for (const line of parseEnvFile(text).lines) {
      const key = line.text.trimEnd();
      // Two lines alike, one of them inside a value: hidden.
      if (line.kind !== "blank" && this.known.get(key)?.kind !== "value") this.known.set(key, line);
    }
    addValues(this.values, text);
  }

  apply(output: string): string {
    const lines = output.split("\n");
    const reader = new ValueReader(lines);
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const known = this.knownLine(line);
      if (known !== null) { out.push(known); continue; }
      const found = assignmentIn(line);
      if (found) {
        const shown = maskFrom(line, found.valueAt);
        if (shown !== line) this.masked++;
        this.afterMask = shown !== line;
        out.push(shown);
        for (const { line: last } = reader.endOf(i, found.valueAt); i < last; i++) out.push(this.hidden(lines[i + 1]));
        continue;
      }
      out.push(this.unrecognised(line));
    }
    return out.join("\n");
  }

  private knownLine(line: string): string | null {
    const end = line.trimEnd().length;
    for (const at of bodiesOf(line)) {
      const known = this.known.get(line.slice(at, end));
      if (!known) continue;
      if (known.kind === "value") return this.hide(line.slice(0, at));
      const changed = known.shown !== known.text;
      if (changed) this.masked++;
      this.afterMask = changed;
      return changed ? line.slice(0, at) + known.shown.trimEnd() + line.slice(end) : line;
    }
    return null;
  }

  private unrecognised(line: string): string {
    const number = (LINE_NUMBER.exec(line) ?? GREP_NUMBER.exec(line))?.[0] ?? "";
    const body = line.slice(number.length);
    if (/^\s*#/.test(body)) return number + redact(body);
    return (number !== "" && body.trim() !== "") || this.values.isIn(line) ? this.hidden(line) : line;
  }

  private hidden(line: string): string {
    return this.hide(LINE_NUMBER.exec(line)?.[0] ?? "");
  }

  private hide(before: string): string {
    if (!this.afterMask) this.masked++;
    this.afterMask = true;
    return before + ENV_VALUE_MASK;
  }
}

/** The lines a tool printed of the dotenv file at `path`, with every value
 *  masked: each assignment keeps its name, an empty value stays empty, comments
 *  stay less any key in them. One line comes back for each that went in. */
export function dotenvLinesShown(printed: string, path: string): { text: string; masked: number } {
  const mask = new DotenvMask(fileText(path) ?? "");
  return { text: mask.apply(printed), masked: mask.masked };
}

/** What a tool printed of the dotenv file at `path`, its values masked. The note
 *  tells the model what it is looking at and the way to use a value unseen. */
export function dotenvKeysOnly(result: ToolResult, path: string): ToolResult {
  if (typeof result.content !== "string") return result;
  const { text, masked } = dotenvLinesShown(result.content, path);
  return withMetadata({ ...result, content: `${text}\n${KEYS_ONLY_NOTE}` }, { values_masked: masked, keys_only: true });
}

// ── A command's output ──

/** A word of the language is a password only where something says so: with
 *  `POSTGRES_PASSWORD=postgres`, "postgres is ready" is not the password. */
const isWord = (value: string): boolean => /^[a-z]+$/.test(value);
const PEM_EDGE = /^-----(?:BEGIN|END) /;
/** `NAME=`, `NAME: `, `"NAME":"`: what a value stands after. */
const NAMED = /(?<![\w.-])([A-Za-z_][\w.-]*)["']?[ \t]*[=:][ \t]*["'`]?/g;
/** Shorter than this, a value alone on a line says nothing. */
const MIN_ALONE = 4;

interface Hidden { start: number; end: number; name: string }

/** The credentials of some dotenv files, and where they stand in a text. */
export class EnvCredentials {
  private readonly anywhere = new Pieces();
  private readonly nameOf = new Map<string, string>();
  /** Values hidden where their name, or nothing else on the line, says it. */
  private readonly alone = new Map<string, string>();
  private readonly named = new Map<string, Set<string>>();
  /** Short last lines of values over several (`Ab==`). */
  private readonly tails = new Set<string>();
  readonly found = new Set<string>();

  constructor(paths: readonly string[]) {
    for (const path of paths) {
      for (const a of parseEnvFile(fileText(path) ?? "").assignments) if (isEnvCredential(a)) this.add(a);
    }
  }

  private add({ name, value }: EnvAssignment): void {
    const forms = [value, JSON.stringify(value).slice(1, -1)];
    this.named.set(name, new Set([...(this.named.get(name) ?? []), ...forms]));
    const inUrl = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:([^\s@/]+)@/i.exec(value)?.[1];
    const lines = value.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l !== "" && !PEM_EDGE.test(l));
    for (const piece of [...forms, ...lines, ...(inUrl ? [inUrl] : [])]) {
      const p = piece.trim();
      if (p.length >= MIN_PIECE && !isWord(p)) { this.anywhere.add(p); this.nameOf.set(p, name); }
      else if (lines.length > 1) this.tails.add(p);
      else if (p.length >= MIN_ALONE && p !== inUrl) this.alone.set(p, name);
    }
  }

  private hiddenIn(text: string): Hidden[] {
    const hidden: Hidden[] = [];
    for (const { start, end } of this.anywhere.stretches(text)) hidden.push({ start, end, name: this.nameOf.get(text.slice(start, end)) ?? "" });
    for (const m of text.matchAll(NAMED)) {
      const start = m.index + m[0].length;
      for (const value of this.named.get(m[1]) ?? []) {
        if (text.startsWith(value, start) && !/\w/.test(text[start + value.length] ?? "")) hidden.push({ start, end: start + value.length, name: m[1] });
      }
    }
    if (this.alone.size + this.tails.size > 0) this.wholeLines(text, hidden);
    return hidden.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  private wholeLines(text: string, hidden: Hidden[]): void {
    const masked = new Set(hidden.map((h) => text.lastIndexOf("\n", h.end - 1) + 1));
    let at = 0;
    let before = false;
    for (const line of text.split("\n")) {
      const body = line.replace(/^[+-]/, "").trim();
      const name = this.alone.get(body) ?? (before && this.tails.has(body) ? "" : undefined);
      const start = at + line.indexOf(body);
      if (name !== undefined && body !== "") hidden.push({ start, end: start + body.length, name });
      before = masked.has(at);
      at += line.length + 1;
    }
  }

  /** `text` with each credential masked where it stands and nothing else changed. */
  mask(text: string): string {
    let out = "";
    let done = 0;
    for (const { start, end, name } of this.hiddenIn(text)) {
      if (start < done) continue;
      out += text.slice(done, start) + ENV_VALUE_MASK;
      done = end;
      if (name) this.found.add(name);
    }
    return done === 0 ? text : out + text.slice(done);
  }

  /** What the model is told, or null when nothing was masked. */
  note(): string | null {
    if (this.found.size === 0) return null;
    return `[masked as ${ENV_VALUE_MASK}: the value${this.found.size === 1 ? "" : "s"} of ${[...this.found].join(", ")} from the dotenv file this command read. ` +
      "Everything else is as printed. To use one, let the program load the file itself; a {{NAME}} placeholder in http_request, or secret_env, uses one the vault holds.]";
  }
}

/** Every value the dotenv templates at `paths` hold: published, so no secret. */
export function templateValues(paths: readonly string[]): ReadonlySet<string> {
  return new Set(paths.flatMap((path) => parseEnvFile(fileText(path) ?? "").assignments.map((a) => a.value)));
}
