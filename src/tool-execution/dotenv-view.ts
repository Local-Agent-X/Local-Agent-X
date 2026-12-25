// What the model is shown of a dotenv file: its names, never its values.
//
// Two channels carry one. A tool that opened the file by path (`read`, `grep`)
// prints the file's own lines, some or all of them; a command that read it
// (`cat .env`, `grep KEY .env`, `. ./.env && npm test`) prints anything. What
// was printed is judged against the file as it stands on disk, read by its own
// parser (security/secrets/env-file.ts), and not by how the printed text looks:
// a page of a file that opens halfway down a private key holds nothing that
// says so, and until 2026-12-25 the lines of a key under its first were shown.

import { readFileSync, statSync } from "node:fs";
import { assignmentIn, ENV_VALUE_MASK, maskFrom, parseEnvFile, redact, ValueReader, type EnvLine } from "../security/secrets/index.js";
import { isDotenvFile } from "../security/layer/sensitive-paths.js";
import { withMetadata } from "../tools/result-helpers.js";
import type { ToolResult } from "../types.js";

const KEYS_ONLY_NOTE =
  "[values masked: this is a secrets file, so its keys are shown and its values never are. " +
  "list_secrets names what the vault holds; a {{NAME}} placeholder in http_request, or secret_env for a command, uses one.]";

/** Above this size a file is not read to judge an echo: taken as carried. */
const FILE_OVERLAP_CAP = 1 << 20;
/** The shortest piece of a file that says a text carries it. */
const MIN_PIECE = 8;

function fileText(path: string): string | null {
  try {
    return statSync(path).size > FILE_OVERLAP_CAP ? null : readFileSync(path, "utf-8");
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
    if (this.byHead.size === 0) return false;
    for (let i = 0; i + MIN_PIECE <= text.length; i++) {
      const byLength = this.byHead.get(text.slice(i, i + MIN_PIECE));
      if (!byLength) continue;
      for (const [length, pieces] of byLength) if (pieces.has(text.slice(i, i + length))) return true;
    }
    return false;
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
  const text = fileText(path);
  if (text === null) return false;
  const pieces = new Pieces();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    pieces.add(line);
    const eq = line.indexOf("=");
    if (eq >= 0) pieces.add(line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  if (isDotenvFile(path)) addValues(pieces, text);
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

/** Is this a line only the file can say is a value: a later line of one, or
 *  `NAME: value`? A command prints other things too, so a short one (`}`) is
 *  left to stand there. */
function onlyFileTells(line: EnvLine): boolean {
  return line.kind === "value" ? line.text.trim().length >= MIN_PIECE : line.kind === "assignment" && !assignmentIn(line.text);
}

/** The printed lines of a dotenv file, masked. `ownLines`: the text is a tool's
 *  print of the file's own lines, so a numbered line that is not recognised is
 *  one too, and is hidden unless it is a name or a comment. */
class DotenvMask {
  masked = 0;
  private afterMask = false;
  private readonly known = new Map<string, EnvLine>();
  private readonly values = new Pieces();

  constructor(files: readonly string[], private readonly ownLines: boolean) {
    for (const text of files) {
      for (const line of parseEnvFile(text).lines) {
        const key = line.text.trimEnd();
        if (line.kind === "blank" || !(ownLines || onlyFileTells(line))) continue;
        // Two lines alike, one of them inside a value: hidden.
        if (this.known.get(key)?.kind !== "value") this.known.set(key, line);
      }
      if (ownLines) addValues(this.values, text);
    }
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
      out.push(this.ownLines ? this.unrecognised(line) : line);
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

/** The result masked, its string metadata too: the rendered header prints it. */
function keysOnly(result: ToolResult, files: readonly string[], ownLines: boolean): ToolResult {
  if (typeof result.content !== "string") return result;
  const mask = new DotenvMask(files, ownLines);
  const content = mask.apply(result.content);
  const values_masked = mask.masked;
  const metadata = Object.fromEntries(Object.entries(result.metadata ?? {}).map(([k, v]) => [k, typeof v === "string" ? mask.apply(v) : v]));
  return withMetadata({ ...result, content: `${content}\n${KEYS_ONLY_NOTE}` }, { ...metadata, values_masked, keys_only: true });
}

/** What a tool printed of the dotenv file at `path`, with every value masked:
 *  each assignment keeps its name, an empty value stays empty, comments stay
 *  less any key in them, and no other line of a value is shown. The note tells
 *  the model what it is looking at and the way to use a value unseen. */
export function dotenvKeysOnly(result: ToolResult, path: string): ToolResult {
  const text = fileText(path);
  return keysOnly(result, text === null ? [] : [text], true);
}

/** The output of a finished command that read the dotenv files at `paths`, with
 *  every value masked, or null when what is left still carries one (`cut -d=
 *  -f2 .env`). The masking is this harness's own, never the command's. */
export function dotenvCommandKeysOnly(result: ToolResult, paths: readonly string[]): ToolResult | null {
  if (typeof result.content !== "string") return null;
  const masked = keysOnly(result, paths.map(fileText).filter((t): t is string => t !== null), false);
  const shown = [masked.content, ...Object.values(masked.metadata ?? {}).filter((v) => typeof v === "string")].join("\n");
  return paths.some((p) => outputCarriesFile(shown, p)) ? null : masked;
}
