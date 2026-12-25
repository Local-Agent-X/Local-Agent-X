// What the model is shown of a dotenv file a tool opened by path (`read`,
// `grep`): the file's own lines, some or all of them, names shown and values
// never. What a command prints of one is env-mask.ts.
//
// Judged against the file on disk, read by its own parser (security/secrets/
// env-file.ts), and not by how the text looks: a page of a file that opens
// halfway down a private key holds nothing that says so.

import { readFileSync, statSync } from "node:fs";
import { assignmentIn, ENV_VALUE_MASK, maskFrom, parseEnvFile, redact, ValueReader, type EnvLine } from "../security/secrets/index.js";
import { withMetadata } from "../tools/result-helpers.js";
import type { ToolResult } from "../types.js";
import { Pieces } from "./text-pieces.js";

const KEYS_ONLY_NOTE =
  "[values masked: this is a secrets file, so its keys are shown and its values never are. " +
  "list_secrets names what the vault holds; a {{NAME}} placeholder in http_request, or secret_env for a command, uses one.]";

/** Above this size a file is not read to judge an echo: taken as carried. */
const FILE_OVERLAP_CAP = 1 << 20;
/** A credential file past this is not parsed: it is no file of settings, and
 *  the parse runs on the server's own thread. Its text is withheld whole. */
const DOTENV_CAP = 1 << 20;
export function fileText(path: string, cap = DOTENV_CAP): string | null {
  try {
    return statSync(path).size > cap ? null : readFileSync(path, "utf-8");
  } catch {
    return null;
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
