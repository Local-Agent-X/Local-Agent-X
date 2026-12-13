/**
 * Which files a tool result showed the session, so the stale-read guard
 * (tool-execution/run-sandboxed.ts) can tell a file the model has seen from one
 * it has not. A `read` of the file itself and the session's own writes are
 * recorded by read-state.ts; every other result that prints file text comes
 * through here, and through nothing else.
 *
 * ONE definition, whatever printed the text:
 *
 *   A result showed the session a file when it printed every line of the file
 *   as it was on disk at that moment, and attributes those lines to that
 *   file's own path.
 *
 * Attribution is never read off the text of another file. It comes from the
 * tool, which is the only one that knows whose line a printed line is
 * (types.ts PrintedFileText), or, for a shell command, from the command naming
 * the file or the output labelling it. A file nothing attributes lines to is
 * never credited, however much of its text sits in the result: one read with
 * `include_imports` once cleared writes to four files it had not printed,
 * because each one's short text appeared somewhere inside the files it had
 * (review of 2026-12-12).
 *
 * What follows from the definition:
 *  - Each result is judged alone, when it is delivered, against the file on
 *    disk. Two results that each printed part of a file do not add up: the file
 *    can change between them, and nothing here remembers half a file.
 *  - A search aimed at one file counts when it printed every line of it, the
 *    same as a search of a folder does for each file it printed whole.
 *  - What is recorded is the hash of the text the result was checked against.
 *    The guard compares it with the file as it is when the write arrives, the
 *    way it does for a read, so any change since (a line dropped from the end,
 *    a space added, a line ending rewritten) is refused.
 *  - How the lines are broken (LF or CRLF, and whether the last one is ended)
 *    is the one thing a print does not show. It is not asked of the result,
 *    and it is covered by the hash from then on.
 *  - A file that is not text (a NUL, bytes that are not UTF-8) is never
 *    credited: what was printed of it is not what it holds.
 *  - A clipped result, a redacted one, or one cut by the size budget lacks
 *    lines, so it shows nothing whole. Only what the model was delivered is
 *    judged (tool-execution/audit-tool-call.ts records after the budget).
 *
 * Kept per session, bounded, in memory: a restart forgets it, and the next
 * refusal is the honest fallback.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PrintedFileText } from "../types.js";
import { matchesSensitivePath, realpathDeep } from "../security/layer/index.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { importSectionPath } from "./read-imports.js";

/** Files remembered per session; the one shown longest ago is dropped past this. */
export const MAX_SHOWN_FILES = 512;
/** Sessions kept; the least recently active is dropped past this. */
const MAX_SESSIONS = 32;
/** A file larger than this is never printed whole inside one result. */
const MAX_FILE_BYTES = 256 * 1024;
/** Files one shell command can name, and output lines tried as a label. */
const MAX_NAMED = 256;
/** Text read from disk to judge one shell result; past it no more files are
 *  opened, and the ones not opened are not credited. */
const MAX_COMPARED_CHARS = 4 * 1024 * 1024;

/** What says whose text a result prints: the tool's own statement, or for a
 *  shell command the command it ran. */
export type ShownSource = PrintedFileText | { command: string };

/** The files as this module reads them. The disk in the dispatcher; a replay
 *  of recorded results, or a test, supplies its own. */
export interface FileView {
  /** The absolute path a path as written names (an argument of a command, a
   *  label in its output), `base` being the folder a `cd` moved to. */
  resolve(written: string, base?: string): string | null;
  /** The file's text now; null when it is missing, not text, or larger than
   *  `maxBytes` (never more than MAX_FILE_BYTES). */
  text(path: string, maxBytes?: number): string | null;
  /** What a folder holds; nothing when it cannot be listed. */
  entries(dir: string): { name: string; folder: boolean }[];
  /** One key per file, however its path is spelled. */
  key(path: string): string;
}

export function diskView(sessionId: string | undefined): FileView {
  return {
    resolve(written, base) {
      try {
        return base && !isAbsolute(written) && !written.startsWith("~") ? join(base, written) : resolveAgentPath(written, sessionId);
      } catch { return null; }
    },
    // A file that is not text cannot be shown by printing it: bytes that do
    // not decode all print as the same mark, and a NUL (a binary file, UTF-16)
    // is printed by nothing here. A credential path is never opened to find
    // out: its text is withheld from every result, so none can have shown it.
    text(path, maxBytes = MAX_FILE_BYTES) {
      try {
        if (matchesSensitivePath(process.platform === "win32" ? path.toLowerCase() : path)) return null;
        const st = statSync(path);
        if (!st.isFile() || st.size > Math.min(maxBytes, MAX_FILE_BYTES)) return null;
        const bytes = readFileSync(path);
        const text = bytes.toString("utf-8");
        return text.includes("\0") || !Buffer.from(text, "utf-8").equals(bytes) ? null : text;
      } catch { return null; }
    },
    entries(dir) {
      try {
        return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, folder: e.isDirectory() }));
      } catch { return []; }
    },
    // The key read-state.ts uses, so a junction and its target are one file.
    key(path) {
      try { return realpathDeep(path); } catch { return path; }
    },
  };
}

/** session -> (file key -> hash of the text the session was shown). */
const shown = new Map<string, Map<string, string>>();

const hashOf = (text: string): string => createHash("sha1").update(text).digest("hex");

/** A line without the carriage return of a CRLF break: the break is not text. */
const cr = (line: string): string => (line.endsWith("\r") ? line.slice(0, -1) : line);

/** The file's lines. The break that ends the last line makes no line of its own. */
function linesOf(text: string): string[] {
  const lines = text.split("\n").map(cr);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Lines a result printed under a path, by line number. null: one number was
 *  printed with two different texts, so the result proves nothing of the file. */
type Printed = Map<string, Map<number, string> | null>;

function put(printed: Printed, path: string, n: number, text: string): void {
  const lines = printed.get(path);
  if (lines === null) return;
  if (!lines) printed.set(path, new Map([[n, text]]));
  else if (lines.has(n) && lines.get(n) !== text) printed.set(path, null);
  else lines.set(n, text);
}

/** A read that appended its imports: `<n>\t<text>` lines of the file read, then
 *  of each import under its own header (read-imports.ts). */
function numberedLines(delivered: string, main: string): Printed {
  const printed: Printed = new Map();
  let file = main;
  for (const raw of delivered.split("\n")) {
    const line = cr(raw);
    const section = importSectionPath(line);
    if (section !== null) { file = section; continue; }
    const tab = line.indexOf("\t");
    if (tab > 0 && /^\d+$/.test(line.slice(0, tab))) put(printed, file, Number(line.slice(0, tab)), line.slice(tab + 1));
  }
  return printed;
}

/** A content search: `<path>:<n>:<text>` for a match, `<path>-<n>-<text>` for a
 *  line of context, of the files the tool says it printed and no other. A line
 *  two of those files could own (`cfg-1-x.txt:1:a` is line 1 of `cfg-1-x.txt`,
 *  or a context line of `cfg`) is credited to neither. */
function locatedLines(delivered: string, paths: readonly string[]): Printed {
  const printed: Printed = new Map();
  const declared = new Set(paths);
  const lengths = new Set(paths.map((p) => p.length));
  const longest = Math.max(0, ...lengths);
  const locator = /([:-])(\d+)\1/g;
  for (const raw of delivered.split("\n")) {
    const line = cr(raw);
    let owner: { path: string; n: number; text: string } | null | undefined;
    locator.lastIndex = 0;
    for (let m = locator.exec(line); m !== null && m.index <= longest; m = locator.exec(line)) {
      if (lengths.has(m.index) && declared.has(line.slice(0, m.index))) {
        owner = owner === undefined ? { path: line.slice(0, m.index), n: Number(m[2]), text: line.slice(m.index + m[0].length) } : null;
      }
      locator.lastIndex = m.index + 1;
    }
    if (owner) put(printed, owner.path, owner.n, owner.text);
  }
  return printed;
}

/** A content search of one file: `<n>:<text>` and `<n>-<text>`, no path. */
function bareLines(delivered: string, path: string): Printed {
  const printed: Printed = new Map();
  for (const raw of delivered.split("\n")) {
    const line = cr(raw);
    const m = /^(\d+)[:-]/.exec(line);
    if (m) put(printed, path, Number(m[1]), line.slice(m[0].length));
  }
  return printed;
}

/** Whether the numbered lines are the file, first line to last, nothing over. */
function everyLine(lines: Map<number, string>, want: string[]): boolean {
  return want.length > 0 && lines.size === want.length && want.every((text, i) => lines.get(i + 1) === text);
}

/** One way of reading a shell's output as printed files: its lines with that
 *  way's marks taken off, and which lines carried the marks. */
interface Reading { lines: string[]; marked: boolean[] }

const LINE_END_MARK = /\$$/;
const LINE_NUMBER = /^ *\d+\t/;
/** `cat -A`/`-e`/`-E` marks each line end with `$` and a tab as `^I`
 *  (2026-11-13 rerun: five writes refused after a `cat -A` loop). */
const unmark = (line: string): string => line.replace(LINE_END_MARK, "").replace(/\^I/g, "\t");

const ASKS_END_MARKS = /\bcat\b[^|;&]*\s(-[a-zA-Z]*[AeE][a-zA-Z]*|--show-all|--show-ends)(\s|$)/;
const ASKS_NUMBERS = /\bnl\b|\bcat\b[^|;&]*\s(-[a-zA-Z]*[nb][a-zA-Z]*|--number(-nonblank)?)(\s|$)/;

/** The ways a shell prints a file: as is, and, when the command asks for them,
 *  with line-end marks, with line numbers (`cat -n`, `nl`), or both. A marked
 *  reading takes a file only from lines that carry the marks: `price$` from a
 *  plain `cat` is the text `price$`, never a marked `price`. Every reading
 *  keeps the output's lines one for one. */
function readings(out: string, command: string): Reading[] {
  const raw = out.replace(/\r\n/g, "\n").split("\n");
  const list: Reading[] = [{ lines: raw, marked: raw.map(() => true) }];
  const marks = ASKS_END_MARKS.test(command);
  const numbers = ASKS_NUMBERS.test(command);
  if (marks) list.push({ lines: raw.map(unmark), marked: raw.map((l) => LINE_END_MARK.test(l)) });
  if (numbers) list.push({ lines: raw.map((l) => l.replace(LINE_NUMBER, "")), marked: raw.map((l) => LINE_NUMBER.test(l)) });
  if (marks && numbers) {
    list.push({ lines: raw.map((l) => unmark(l).replace(LINE_NUMBER, "")), marked: raw.map((l) => LINE_END_MARK.test(l) && LINE_NUMBER.test(l)) });
  }
  return list;
}

/** Where `want` sits in the reading as a run of whole lines no file has been
 *  given yet (at `at` only, when given); -1 when nowhere. */
function runAt(reading: Reading, want: string[], taken: boolean[], at?: number): number {
  const { lines, marked } = reading;
  const last = Math.min(at ?? Infinity, lines.length - want.length);
  for (let i = at ?? 0; i <= last; i++) {
    if (want.every((text, k) => marked[i + k] && !taken[i + k] && lines[i + k] === text)) return i;
  }
  return -1;
}

const GLOB = /[*?[\]]/;

/** The names a last-segment glob (`*.ts`) matches, the way a shell expands it:
 *  `*` and `?` within one name, and a leading dot only when written. */
function globbed(pattern: string, names: string[]): string[] {
  if (/[[\]]/.test(pattern)) return [];
  const source = pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/\\\\]*").replace(/\?/g, "[^/\\\\]");
  const re = new RegExp(`^${source}$`, process.platform === "win32" ? "i" : "");
  return names.filter((name) => re.test(name) && (pattern.startsWith(".") || !name.startsWith(".")));
}

/** A command that prints the files it is given, where a command starts: at the
 *  head of a simple command, after a `|` or an opening bracket, or run by
 *  xargs, -exec, do or then. `echo cat x` is not one. A printer not listed here
 *  earns nothing, and the guard asks for a read. */
const PRINTS_FILES = /(?:^|[|({]|\bxargs\s+(?:-\S+\s+)*|-exec\s+|\b(?:do|then|else|sudo)\s+)\s*(?:cat|nl|head|tail|more|less|bat|batcat|type|get-content|gc)(?=\s|$)/i;

const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);

/** The files under a folder whose name the pattern matches, the way
 *  `find <folder> -name '<pattern>'` walks it; bounded. */
function under(dir: string, pattern: string, view: FileView, out: Set<string>): void {
  const queue = [dir];
  for (let visited = 0; queue.length > 0 && visited < 64 && out.size < MAX_NAMED; visited++) {
    const here = queue.shift()!;
    const entries = view.entries(here);
    for (const name of globbed(pattern, entries.filter((e) => !e.folder).map((e) => e.name))) out.add(join(here, name));
    for (const e of entries) {
      if (e.folder && !SKIPPED_FOLDERS.has(e.name)) queue.push(join(here, e.name));
    }
  }
}

/** The files a shell command names as its arguments: a path written out, a
 *  glob in its last segment (`src/*.ts`), or a name pattern beside a folder
 *  the command names (`find src -name '*.ts'`). A word holding a variable or a
 *  brace names nothing; the output's own labels are read for those
 *  (shellShown). A relative path is read from the folder the command had moved
 *  to (`cd`) when it was written; `bases` is every folder the command ran in. */
function namedByCommand(command: string, view: FileView): { files: string[]; bases: (string | undefined)[]; prints: boolean } {
  // One unit per simple command or pipeline. Naming a file is not printing it
  // (`ls .nvmrc`, `wc -l data.json`): a word names a file only in a unit that
  // prints files, or in the list of a `for` loop whose body does.
  const units = command.slice(0, 20_000).split(/;|&&|\|\||\r?\n/);
  const prints = units.map((unit) => PRINTS_FILES.test(unit));
  let base: string | undefined;
  const bases: (string | undefined)[] = [undefined];
  const named = new Set<string>();
  const plain: string[] = [];
  const patterns: string[] = [];
  units.forEach((unit, u) => {
    const words = [...unit.matchAll(/"([^"]*)"|'([^']*)'|[^\s|&()<>"']+/g)].map((m) => m[1] ?? m[2] ?? m[0]).slice(0, 200);
    const listed = /^\s*for\s+\w+\s+in\s/.test(unit) && prints.slice(u + 1).some(Boolean);
    for (let i = 0; i < words.length && named.size < MAX_NAMED; i++) {
      const word = words[i];
      if (!word || word.startsWith("-") || /[$`{}]/.test(word)) continue;
      if (words[i - 1] === "cd") {
        base = view.resolve(word, base) ?? base;
        if (bases.length < 4) bases.push(base);
        continue;
      }
      if (!prints[u] && !listed) continue;
      if (!GLOB.test(word)) {
        const path = view.resolve(word, base);
        if (!path) continue;
        named.add(path);
        plain.push(path);
        continue;
      }
      const cut = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
      if (cut === -1 && patterns.length < 4) patterns.push(word);
      const folder = cut === -1 ? "." : word.slice(0, cut) || "/";
      const dir = GLOB.test(folder) ? null : view.resolve(folder, base);
      if (!dir) continue;
      const names = view.entries(dir).filter((e) => !e.folder).map((e) => e.name);
      for (const name of globbed(word.slice(cut + 1), names)) named.add(join(dir, name));
    }
  });
  // Folders are looked for only when the command wrote a bare name pattern.
  const folders = patterns.length > 0 ? plain.slice(0, 16).filter((path) => view.entries(path).length > 0).slice(0, 4) : [];
  for (const folder of folders) {
    for (const pattern of patterns) under(folder, pattern, view, named);
  }
  return { files: [...named], bases, prints: prints.some(Boolean) };
}

/** The path a line of output is a label for: the whole line once its rule
 *  characters are off (`=== src/a.ts`, `==> src/a.ts <==`, `src/a.ts:`). */
function labelOf(line: string): string | null {
  const bare = line.replace(/^[\s=#*>\-[(<:]+/, "").replace(/[\s=#*<\-\])>:]+$/, "");
  if (!bare || bare.length > 1024 || !/[./\\]/.test(bare) || /[(){};,="'|<>*?$`]/.test(bare)) return null;
  return /\s/.test(bare) && !/^([A-Za-z]:[\\/]|\/)/.test(bare) ? null : bare;
}

interface ShownFile { path: string; text: string }
interface Candidate extends ShownFile { want: string[] }

/** A shell command's output holds no line numbers and no path of its own, so a
 *  file is attributed in one of two ways, and only for a command that prints
 *  files (PRINTS_FILES): the command gives the file to its printer, and the
 *  output holds every line of it as a run of whole lines; or a line of the
 *  output labels it, and every line of it follows that label. A printed line
 *  is given to one file only, the longest first, so a short file is never
 *  found inside the print of a longer one. Line-end marks and line numbers are
 *  taken off only when the command asked for them.
 *
 *  LIMIT, stated because it is real: a shell's output says nothing of where a
 *  line came from, so this is the one source where attribution is inferred,
 *  and it can be wrong. `cat $OTHER; cat .nvmrc 2>/dev/null` gives `.nvmrc` to
 *  a printer, and a `20` on a line of the other file's print is taken for it
 *  when the second `cat` printed nothing new. The session was then given the
 *  file's exact current text by a command that printed that file; which lines
 *  of the output were its own is what cannot be known. */
function shellShown(delivered: string, command: string, view: FileView): ShownFile[] {
  const known = new Map<string, Candidate | null>();
  // A file longer than the output cannot be whole inside it, so it is not
  // opened (a CRLF file printed with LF, in three-byte characters, is the
  // most its bytes can exceed the output's length by).
  const largest = delivered.length * 6 + 16;
  let compared = 0;
  const fileAt = (path: string): Candidate | null => {
    if (!known.has(path)) {
      const text = compared < MAX_COMPARED_CHARS ? view.text(path, largest) : null;
      compared += text?.length ?? 0;
      known.set(path, text === null || text.trim() === "" ? null : { path, text, want: linesOf(text) });
    }
    return known.get(path) ?? null;
  };
  const { files, bases, prints } = namedByCommand(command, view);
  if (!prints) return [];
  const named = files.map(fileAt).filter((f): f is Candidate => f !== null).sort((a, b) => b.want.length - a.want.length);
  const found = new Map<string, ShownFile>();
  const all = readings(delivered, command);
  // One record of the lines given away, for every reading: a line is one
  // file's however it is read.
  const taken = new Array<boolean>(all[0].lines.length).fill(false);
  for (const reading of all) {
    const give = (file: Candidate, at?: number): void => {
      const start = runAt(reading, file.want, taken, at);
      if (start === -1) return;
      taken.fill(true, start, start + file.want.length);
      const key = view.key(file.path);
      if (!found.has(key)) found.set(key, { path: file.path, text: file.text });
    };
    for (const file of named) give(file);
    // A label is a line no file's print holds: a path written inside a file
    // the command printed is that file's text. A relative label is read from
    // each folder the command ran in; when two of them hold a file its lines
    // could be, it names neither.
    let tried = 0;
    for (let i = 0; i < reading.lines.length && tried < MAX_NAMED; i++) {
      const label = taken[i] ? null : labelOf(reading.lines[i]);
      if (label === null) continue;
      tried++;
      const hits = new Map<string, Candidate>();
      for (const base of bases) {
        const path = view.resolve(label, base);
        const file = path ? fileAt(path) : null;
        if (file && runAt(reading, file.want, taken, i + 1) !== -1) hits.set(view.key(file.path), file);
      }
      if (hits.size === 1) give([...hits.values()][0], i + 1);
    }
  }
  return [...found.values()];
}

/** The files this result showed whole, each with the text it was checked
 *  against. The one place the definition at the top of this file is decided. */
export function filesShownWhole(delivered: string, source: ShownSource, view: FileView): ShownFile[] {
  if ("command" in source) return shellShown(delivered, source.command, view);
  const numbered = "numbered" in source;
  const printed = numbered ? numberedLines(delivered, source.numbered)
    : "located" in source ? locatedLines(delivered, source.located)
    : bareLines(delivered, source.lines);
  const out: ShownFile[] = [];
  for (const [path, lines] of printed) {
    if (lines === null || !isAbsolute(path)) continue;
    const text = view.text(path);
    if (text === null || text.trim() === "") continue; // an empty file proves nothing
    const want = linesOf(text);
    // A read numbers the empty line after a final break; a search prints none.
    if (numbered && text.endsWith("\n") && lines.get(want.length + 1) === "") lines.delete(want.length + 1);
    if (everyLine(lines, want)) out.push({ path, text });
  }
  return out;
}

/** Remember the files a result the session was given showed whole. */
export function recordShown(sessionId: string | undefined, delivered: string, source: ShownSource, view: FileView = diskView(sessionId)): void {
  if (!delivered) return;
  const files = filesShownWhole(delivered, source, view);
  if (files.length === 0) return;
  const session = sessionId || "default";
  const mine = shown.get(session) ?? new Map<string, string>();
  for (const file of files) {
    const key = view.key(file.path);
    mine.delete(key); // re-insert: Map order is the recency order
    mine.set(key, hashOf(file.text));
  }
  while (mine.size > MAX_SHOWN_FILES) mine.delete(mine.keys().next().value as string);
  shown.delete(session);
  shown.set(session, mine);
  if (shown.size > MAX_SESSIONS) shown.delete(shown.keys().next().value as string);
}

/** Whether a result showed this session the file, and the file is still the
 *  text it was shown. */
export function shownAndUnchanged(sessionId: string | undefined, path: string, view: FileView = diskView(sessionId)): boolean {
  const was = shown.get(sessionId || "default")?.get(view.key(path));
  if (was === undefined) return false;
  const text = view.text(path);
  return text !== null && hashOf(text) === was;
}

/** Test-only: forget everything, as a restart does. */
export function _resetShownForTest(): void {
  shown.clear();
}
