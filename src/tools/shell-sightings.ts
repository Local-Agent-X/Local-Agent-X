/**
 * What the session's recent shell commands showed the model, so the
 * stale-read guard can tell a file the model has seen from one it has not.
 *
 * The guard (tool-execution/run-sandboxed.ts) refuses to overwrite or edit a
 * file "this session hasn't read", and only the `read` tool and the model's own
 * writes counted as reading (read-state.ts). Models routinely read a whole tree
 * in one shell command instead (`for f in src/*.ts; do cat "$f"; done`), and
 * every later write was refused until the file was read again: about 18 of
 * the 26 refusals in the 2026-11-13 LAX-vs-Claude-Code run, one wasted step per
 * file. Parsing the command to learn which files it printed is not reliable
 * (globs, loops, variables), so this decides by CONTENT: a file whose entire
 * current text appears in output the model was given has been seen, exactly.
 * A clipped or partial print does not contain the whole text, so it earns
 * nothing, and the guard's protection is unchanged.
 *
 * The same holds for the two file tools that print files the session did not
 * `read`: a content search, which with its lines of context often shows a short
 * file from first line to last, and a read with `include_imports`, which
 * appends each import numbered like `cat -n`. A model that had read a whole
 * tree that way wrote the files and was refused all 31 times in the
 * 2026-12-11 scoreboard run, a read and a second write for each.
 *
 * Only what the model was delivered is kept (the result after redaction and
 * after the size budget cut it, tool-execution/audit-tool-call.ts), per
 * session, bounded, in memory: a restart forgets it, and the next refusal is
 * the honest fallback.
 */

const MAX_OUTPUTS = 30;
const MAX_CHARS = 2 * 1024 * 1024;
/** Sessions kept; the least recently active is dropped past this. */
const MAX_SESSIONS = 32;

/** What a command printed, or a read appended. */
const recent = new Map<string, string[]>();
/** Content-search results, kept apart: a search prints lines of many files, so
 *  it shows a file only line by line under that file's path, never by holding
 *  a short file's text somewhere among them. */
const searched = new Map<string, string[]>();

const normalize = (s: string): string => s.replace(/\r\n/g, "\n");

/** Remember a result the model was given: a shell command's output, or with
 *  `fromSearch` a content search's. */
export function recordShellOutput(sessionId: string | undefined, delivered: string, fromSearch = false): void {
  if (!delivered) return;
  const store = fromSearch ? searched : recent;
  const key = sessionId || "default";
  const list = store.get(key) ?? [];
  list.push(normalize(delivered));
  let total = list.reduce((n, s) => n + s.length, 0);
  while (list.length > MAX_OUTPUTS || (total > MAX_CHARS && list.length > 1)) total -= list.shift()!.length;
  store.delete(key); // re-insert: Map order is the recency order
  store.set(key, list);
  if (store.size > MAX_SESSIONS) store.delete(store.keys().next().value as string);
}

/** `cat -A`/`-e`/`-E` marks each line end with `$` and a tab as `^I`
 *  (2026-11-13 rerun: five writes refused after a `cat -A` loop). */
const undoLineEndMarks = (out: string): string => out.replace(/\$$/gm, "").replace(/\^I/g, "\t");
/** `cat -n` and `nl` put a right-aligned number and a tab before each line. */
const undoLineNumbers = (out: string): string => out.replace(/^ *\d+\t/gm, "");

/** The ways a shell can print a file whole: as is, with line-end marks, with
 *  line numbers, or both. Each still has to hold the file's ENTIRE text. */
function readings(out: string): string[] {
  const marked = undoLineEndMarks(out);
  return [out, marked, undoLineNumbers(out), undoLineNumbers(marked)];
}

const samePath = (p: string): string => {
  const slashed = p.replace(/\\/g, "/");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
};

/** A content search prints `<path>:<n>:<text>` for a match and `<path>-<n>-<text>`
 *  for a line of context. Whether `out` holds every line of the file at `path`
 *  under its own number: the model then read the file as `read` prints it. A
 *  search that showed some of the lines earns nothing. */
function searchShowedEveryLine(out: string, path: string, fileLines: string[]): boolean {
  const prefix = samePath(path);
  const shown = new Map<number, string>();
  for (const line of out.split("\n")) {
    if (samePath(line.slice(0, path.length)) !== prefix) continue;
    const m = /^[:-](\d+)[:-](.*)$/.exec(line.slice(path.length));
    if (m) shown.set(Number(m[1]), m[2]);
  }
  const last = fileLines.length - 1;
  return fileLines.every((text, i) => {
    const got = shown.get(i + 1);
    return got !== undefined && (i === last ? got.replace(/\s+$/, "") : got) === text;
  });
}

/** Whether `content` (a file's current text) appeared whole in a recent result
 *  this session was given: printed by a command or, when the file's `path` is
 *  passed, line by line under that path (a content search, a shell `grep -n`).
 *  An empty file proves nothing. */
export function shellShowedContent(sessionId: string | undefined, content: string, path?: string): boolean {
  const text = normalize(content).replace(/\s+$/, "");
  if (!text) return false;
  const key = sessionId || "default";
  const printed = recent.get(key) ?? [];
  if (printed.some((out) => readings(out).some((r) => r.includes(text)))) return true;
  if (path === undefined) return false;
  const lines = text.split("\n");
  return [...printed, ...(searched.get(key) ?? [])].some((out) => searchShowedEveryLine(out, path, lines));
}

/** How a file tool's result prints the text of files the session's read record
 *  does not cover, going by its envelope: a content search ("search"), a read
 *  that appended imports ("print"), or not at all. Kept here so the phase layer
 *  does not hardcode those tools' metadata (read-state.ts
 *  seenViewFromReadResult, same reason). */
export function printsOtherFiles(metadata: Record<string, unknown> | undefined): "search" | "print" | null {
  if (metadata?.mode === "content") return "search";
  return Number(metadata?.imports_included) > 0 ? "print" : null;
}

/** Test-only: forget everything, as a restart does. */
export function _resetShellSightingsForTest(): void {
  recent.clear();
  searched.clear();
}
