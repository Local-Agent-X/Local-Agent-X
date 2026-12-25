// Can a value of a credential file come out of the stages of a pipeline? A
// program after them that re-wraps or encodes what it is given (`| base64`)
// leaves nothing to find in the output, so what it was given has to be known.
// `cut -d= -f1 .env | tr A-Z a-z` lists names, `grep PORT .env | rev` one
// setting: neither carries a password, and withholding them hid ordinary work.
//
// A stage is a filter on the lines that hold a value. One this cannot read
// passes them all: the answer errs to yes.

import type { CommandStage } from "../data-lineage/index.js";
import { checkRegexSafety } from "../safe-regex.js";
import { searchPatternOperand } from "../security/layer/search-pattern-operand.js";

/** With more values than this the file is one of secrets, and any line may hold one. */
const MAX_VALUES = 200;

/** The field `cut` or `awk` keeps is what stands before the `=`. */
function keepsNamesOnly({ bin, args }: CommandStage): boolean {
  const line = args.join(" ");
  if (bin === "cut") return /(?:^| )-d ?=(?: |$)/.test(line) && /(?:^| )-f ?1(?: |$)/.test(line);
  if (/^(?:g|m)?awk$/.test(bin)) return /(?:^| )-F ?=(?: |$)/.test(line) && /\{\s*print \$1;?\s*\}/.test(line);
  return bin === "sed" && /^s([/|#])=\.\*\1\1g?$/.test(args.filter((a) => !a.startsWith("-"))[0] ?? "");
}

interface Line { at: number; text: string }

/** A basic pattern as JavaScript writes it: in it `\|` is the operator and `|`
 *  the character. */
const fromBasic = (pattern: string): string => pattern.replace(/\\([|+?(){}])|([|+?(){}])/g, (_, operator?: string, character?: string) => operator ?? `\\${character}`);

/** `source` as a test of a line, or null for one that is not safe to run. */
function lineTest(source: string, flags = ""): ((line: Line) => boolean) | null {
  if (source.length > 256 || checkRegexSafety(source) !== null) return null;
  try {
    const found = new RegExp(source, flags);
    return (line) => found.test(line.text);
  } catch {
    return null;
  }
}

/** The lines `head -3` keeps of the file itself, and those `sed -n 's/^PORT=//p'`
 *  or `sed -n '/PORT/p'` prints; null for any other head or sed. */
function headKeeps({ bin, args }: CommandStage, lines: readonly Line[]): Line[] | null {
  if (bin !== "head") return null;
  const count = /^(?:-n ?|--lines=|-)(\d+)(?: |$)/.exec(args.join(" "))?.[1] ?? (args.some((a) => a.startsWith("-")) ? undefined : "10");
  return count === undefined ? null : lines.filter((l) => l.at < Number(count));
}
function sedKeeps({ bin, args }: CommandStage, lines: readonly Line[]): Line[] | null {
  if (bin !== "sed" || args[0] !== "-n") return null;
  const source = /^(?:s\/((?:[^/\\]|\\.)+)\/[^/]*\/p|\/((?:[^/\\]|\\.)+)\/p)$/.exec(args[1] ?? "");
  const keeps = source && lineTest(fromBasic(source[1] ?? source[2]));
  return keeps ? lines.filter(keeps) : null;
}

/** The lines `grep` keeps, or null when its options or pattern are not read here. */
function grepKeeps({ bin, args }: CommandStage, lines: readonly Line[]): Line[] | null {
  const flags = args.filter((a) => a.startsWith("-"));
  if (!/^[ef]?grep$/.test(bin) || flags.some((f) => !/^-[ivEFwhHnsx]+$/.test(f))) return null;
  const pattern = args[searchPatternOperand([bin, ...args], 0, bin) - 1];
  if (pattern === undefined) return null;
  const has = (letter: string) => flags.some((f) => f.includes(letter));
  const basic = bin === "grep" && !has("E") && !has("F");
  const source = has("F") || bin === "fgrep" ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    : basic ? fromBasic(pattern) : pattern;
  const found = lineTest(source, has("i") ? "i" : "");
  return found && lines.filter((l) => found(l) !== has("v"));
}

/** Can what comes out of `stages`, given the file's `text`, hold one of `values`? */
export function carriesAny(text: string, values: readonly string[], stages: readonly CommandStage[]): boolean {
  if (stages.length === 0) return true;
  if (stages.some(keepsNamesOnly)) return false;
  if (values.length > MAX_VALUES || !values.every((v) => text.includes(v))) return true;
  let lines: Line[] = text.split("\n").map((line, at) => ({ at, text: line })).filter((l) => values.some((v) => l.text.includes(v)));
  if (values.some((v) => !lines.some((l) => l.text.includes(v)))) return true; // one that runs over lines
  // `head` counts the lines it is given: the file's own only when it opens the file.
  stages.forEach((stage, i) => { lines = grepKeeps(stage, lines) ?? sedKeeps(stage, lines) ?? (i === 0 ? headKeeps(stage, lines) : null) ?? lines; });
  return lines.length > 0;
}
