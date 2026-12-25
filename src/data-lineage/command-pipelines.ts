// Where a command's output goes: which pipeline each command of a line is in,
// what a `$(…)` or a shell's body feeds, and so by which stages the text of a
// credential file one of them reads can reach a program that re-wraps or
// encodes it, where no value of it can be found to be hidden.
// tool-execution/pipeline-carry.ts then judges the stages by the file.

import { basename } from "node:path";
import type { PlacedPosition } from "../security/layer/shell-delete-targets.js";
import type { CommandPosition } from "../security/layer/shell-command-positions.js";
import { shellSegments } from "../security/layer/shell-lex.js";

/** One command of a pipeline, as a filter on what it is given. */
export interface CommandStage { bin: string; args: string[] }

// Commands whose output is their input in another shape, where no value of it
// can be found: re-wrapped, reversed, encoded, dumped.
const RESHAPES_BINS: ReadonlySet<string> = new Set(["fold", "fmt", "xxd", "od", "hexdump", "base64", "base32", "basenc", "rev", "split", "csplit", "uuencode", "gzip", "bzip2", "xz", "zstd"]);

/** `tr a-z A-Z` and `cut -c1-30` do too; `tr -d '"'` and `cut -d= -f2` leave values whole. */
export function reshapes(p: CommandPosition): boolean {
  const args = p.words.slice(p.at + 1);
  if (p.bin === "tr") return args.filter((a) => !a.startsWith("-")).length > 1 && args.some((a) => /[A-Za-z0-9!]-[A-Za-z0-9~]|\[:/.test(a));
  if (p.bin === "cut") return args.some((a) => /^(?:-[a-zA-Z]*[cb]|--(?:characters|bytes))/.test(a));
  return RESHAPES_BINS.has(p.bin);
}

export interface Folder { cwd: string | null | undefined; asWritten?: string }

/** The commands of a line and all it nests, each with its pipeline. */
export interface Walk {
  placed: Array<PlacedPosition & { pipe: number }>;
  bare: Array<{ target: string } & Folder>;
  /** The pipelines each pipeline's output goes on into: of a `$(…)`, the one it
   *  stands in; of a shell's body, the shell's. Null where that is not known. */
  into: Map<number, readonly number[] | null>;
  /** The pipeline a shell's body takes its input from. */
  shellOf: Map<number, number>;
}

/** The pipelines of one line's commands, in order: `a | b; c` is two. */
export function numberPipelines(placed: readonly PlacedPosition[], container: readonly number[] | null, out: Walk): void {
  const open: number[] = [];
  for (const p of placed) {
    const { depth, piped } = p.position;
    if (!piped || depth >= open.length) {
      const pipe = out.into.size;
      out.into.set(pipe, depth > 0 ? [open[depth - 1]] : container);
      if (depth > 0) out.shellOf.set(pipe, open[depth - 1]);
      open.length = depth;
      open.push(pipe);
    } else open.length = depth + 1;
    out.placed.push({ ...p, pipe: open[depth] });
  }
}

/** For each nested body, the pipelines of its own `line` it stands in, by the
 *  mark splitNestedCommands leaves in its place; null when that cannot be said
 *  (a subshell leaves none), or when a variable carries it on (`X=$(cat .env)`). */
export function containersOf(bodies: readonly string[], line: string, own: Walk["placed"]): Array<number[] | null> {
  const marks = shellSegments(line).flatMap((s, i) => (s.text.match(/\$NESTED_OUTPUT/g) ?? []).map(() => (/^\s*\w+=/.test(s.text) ? -1 : i)));
  if (marks.length !== bodies.length) return bodies.map(() => null);
  const pipeOf = new Map(own.filter((p) => p.position.depth === 0).map((p) => [p.position.segment, p.pipe]));
  return marks.map((segment) => (pipeOf.has(segment) ? [pipeOf.get(segment)!] : null));
}

/** Commands that put their first operands' text in their last. */
export const COPY_BINS: ReadonlySet<string> = new Set(["cp", "mv", "copy", "copy-item", "move", "move-item", "install", "ln"]);

/** The files the pipeline of the command at `from` leaves its text in: a copy's
 *  target, a `> file`, tee's operands. By name, as another command writes it. */
function leftIn(from: number, walk: Walk): Set<string> {
  const names = new Set<string>();
  for (const { position: p, pipe } of walk.placed) {
    if (pipe !== walk.placed[from].pipe) continue;
    const operands = p.words.slice(p.at + 1).filter((w) => !w.startsWith("-"));
    if (p.bin === "tee") for (const w of operands) names.add(basename(w));
    if (p === walk.placed[from].position && COPY_BINS.has(p.bin) && operands.length > 1) names.add(basename(operands[operands.length - 1]));
    for (const r of p.redirections) if (r.op.includes(">") && !/^(?:\d*|\/dev\/.*)$/.test(r.target)) names.add(basename(r.target));
  }
  return names;
}

export const MAX_WAYS = 256;

/** Each way what the command at `from` prints reaches one that reshapes it. */
export function waysToReshape(from: number | null, reshaping: readonly number[], walk: Walk): CommandStage[][] {
  if (from === null) return [[]];
  const own = walk.placed[from].pipe;
  const reached = new Set<number>();
  let anywhere = false;
  for (const left = [own]; left.length > 0;) {
    const pipe = left.pop()!;
    if (reached.has(pipe)) continue;
    reached.add(pipe);
    const next = walk.into.get(pipe);
    if (next === null) anywhere = true;
    else left.push(...(next ?? []));
  }
  const stage = (i: number): CommandStage => ({ bin: walk.placed[i].position.bin, args: walk.placed[i].position.words.slice(walk.placed[i].position.at + 1) });
  const through = (to: number) => walk.placed.flatMap((p, i) => (p.pipe === own && i >= from && i < to ? [stage(i)] : []));
  const copies = leftIn(from, walk);
  const takesCopy = (into: number) => copies.size > 0 && walk.placed.some((p) => p.pipe === into && [...p.position.words, ...p.position.redirections.map((r) => r.target)].some((w) => copies.has(basename(w))));
  return reshaping.flatMap((i) => {
    const { pipe } = walk.placed[i];
    if (pipe === own) return i >= from ? [through(i)] : [];
    return anywhere || reached.has(pipe) || takesCopy(pipe) || walk.shellOf.get(pipe) === own ? [through(walk.placed.length)] : [];
  });
}
