/**
 * Which words of a command the command itself reads as TEXT, so the shell path
 * guard does not check them as files. Quotes are gone by the time a word is
 * judged, and on Windows a word that starts with one backslash is a path at
 * the root of the drive, so `tr -d '\r'` was refused in workspace mode as
 * touching "\r" outside the workspace (asking eval, 2026-12-29); so were
 * `sed -n '/^Q1/p'`, `awk -F '\t'`, `cut -d '\t'` and `printf '\n'`.
 *
 * Every answer here is the command's own grammar, never a guess from how the
 * word looks:
 *   - a grep/rg pattern (search-pattern-operand.ts);
 *   - every operand of `tr`: they are character sets, and tr opens no file;
 *   - the script of sed, the program of awk, the filter of jq: the first
 *     operand, or each `-e` value, when no flag names a script FILE;
 *   - the value of a flag that takes a separator (`cut -d`, `sort -t`, ...);
 *   - the format of printf and the operands of `echo -e` are not skipped but
 *     read with their backslash escapes decoded, so `'\n'` is a newline while
 *     `'/etc/passwd'` is still the path it spells.
 *
 * Toward checking, always: a word holding a redirect is never text (unquoted,
 * `>out` and a quoted `">"` look alike), a flag this file does not know ends
 * the search for a script (its value could be the file), and a command that
 * runs another (`$(…)`, backticks) gets no answer beyond grep's.
 */
import { searchPatternOperand } from "./search-pattern-operand.js";

export interface TextOperands {
  /** Words that are text to the command: not checked as files. */
  notFiles: ReadonlySet<number>;
  /** Words the command reads backslash escapes in: checked as the text they spell. */
  escaped: ReadonlySet<number>;
}

interface ScriptGrammar {
  /** Flags that take no separate value. */
  plain: RegExp;
  /** Flags whose following words are values, never a file: how many. */
  valued: Readonly<Record<string, number>>;
  /** A flag whose next word is a script; with one, no operand is the script. */
  script?: RegExp;
  /** The same flag written with its script glued on. */
  scriptGlued?: RegExp;
}

const SED: ScriptGrammar = {
  plain: /^(?:-[nErsuz]+|-[nErsuz]*i\S*|--(?:quiet|silent|regexp-extended|posix|debug|separate|unbuffered|null-data|sandbox)|--in-place(?:=.*)?)$/,
  valued: { "-l": 1, "--line-length": 1 },
  script: /^(?:-[nErsuz]*e|--expression)$/,
  scriptGlued: /^--expression=/,
};
const AWK: ScriptGrammar = {
  plain: /^(?:-[Fv].+|--(?:field-separator|assign)=.*)$/,
  valued: { "-F": 1, "-v": 1, "--field-separator": 1, "--assign": 1 },
};
const JQ: ScriptGrammar = {
  plain: /^(?:-[rcnsejaSCMR]+|--(?:raw-output|compact-output|null-input|slurp|exit-status|join-output|ascii-output|sort-keys|color-output|monochrome-output|raw-input|tab|stream|seq|unbuffered))$/,
  valued: { "--arg": 2, "--argjson": 2, "--indent": 1 },
};
const SCRIPT_GRAMMARS: Readonly<Record<string, ScriptGrammar>> = {
  sed: SED, gsed: SED, awk: AWK, gawk: AWK, mawk: AWK, nawk: AWK, jq: JQ, gojq: JQ, jaq: JQ,
};

/** Flags whose value is a separator: the short letters, and the long names. */
const SEPARATOR_FLAGS: Readonly<Record<string, { short: string; long: readonly string[] }>> = {
  cut: { short: "d", long: ["--delimiter", "--output-delimiter"] },
  sort: { short: "t", long: ["--field-separator"] },
  paste: { short: "d", long: ["--delimiters"] },
  join: { short: "t", long: [] },
  column: { short: "so", long: ["--separator", "--output-separator"] },
};

const RUNS_A_COMMAND = /\$\(|`/;
const REDIRECT = /[<>]/;
const NOTHING: ReadonlySet<number> = new Set();

/** The text words of the command whose verb is `verb`, at index `at` of `words`. */
export function textOperands(words: readonly string[], at: number, verb: string): TextOperands {
  const notFiles = new Set<number>();
  const pattern = searchPatternOperand(words, at, verb);
  if (pattern >= 0) notFiles.add(pattern);
  if (words.some((w) => RUNS_A_COMMAND.test(w))) return { notFiles, escaped: NOTHING };
  // A word that could be text: after the verb, and no part of a redirect.
  const plainWord = (i: number) => i > at && i < words.length && !REDIRECT.test(words[i]) && !REDIRECT.test(words[i - 1]);
  const add = (i: number) => { if (plainWord(i)) notFiles.add(i); };

  if (verb === "tr") for (let i = at + 1; i < words.length; i++) add(i);
  const grammar = SCRIPT_GRAMMARS[verb];
  if (grammar) for (const i of scriptWords(words, at, grammar)) add(i);
  const separators = SEPARATOR_FLAGS[verb];
  if (separators) {
    for (let i = at + 1; i < words.length; i++) {
      const w = words[i];
      if ((/^-[A-Za-z]$/.test(w) && separators.short.includes(w[1])) || separators.long.includes(w)) add(i + 1);
      else if (separators.long.some((name) => w.startsWith(`${name}=`))) add(i);
    }
  }
  return { notFiles, escaped: new Set(escapedWords(words, at, verb).filter(plainWord)) };
}

/** The words that are a script or a script flag's value, by the grammar. */
function scriptWords(words: readonly string[], at: number, g: ScriptGrammar): number[] {
  const found: number[] = [];
  let scriptByFlag = false;
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i];
    if (REDIRECT.test(w)) break;
    if (w === "--") { if (!scriptByFlag) found.push(i + 1); break; }
    if (g.script?.test(w)) { found.push(++i); scriptByFlag = true; continue; }
    if (g.scriptGlued?.test(w)) { found.push(i); scriptByFlag = true; continue; }
    if (g.plain.test(w)) continue;
    const values = g.valued[w];
    if (values) { for (let n = 0; n < values; n++) found.push(++i); continue; }
    // A flag not listed here may name a script file, or take a file as its value.
    if (w.startsWith("-")) break;
    if (!scriptByFlag) found.push(i);
    break;
  }
  return found;
}

/** printf's format, and every operand of an echo told to read escapes. */
function escapedWords(words: readonly string[], at: number, verb: string): number[] {
  if (verb === "printf") {
    const format = words[at + 1] === "-v" ? at + 3 : at + 1;
    return format < words.length ? [format] : [];
  }
  if (verb !== "echo" || !/^-[neE]*e[neE]*$/.test(words[at + 1] ?? "")) return [];
  return words.map((_, i) => i).filter((i) => i > at + 1);
}
