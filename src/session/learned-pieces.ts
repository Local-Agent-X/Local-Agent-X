/**
 * Which typed pieces of a message memory may learn from. The learning pass
 * (memory/auto-extract.ts) takes the harness's scaffolding out of a message and
 * drops one that carries outside marks or tries to instruct the model. Shown a
 * bare piece it could not tell that one stood inside such a mark, so the whole
 * message is judged here first, by the same rules: a piece is learned from only
 * when that pass would have kept it with the rest around it.
 */
import { checkMemoryTaint, stripHarnessScaffolding } from "../sanitize.js";

/** What the learning pass reads of `text`. A long run of blanks is cut to what
 *  the patterns can tell apart, since they rescan one from each of its lines. */
function readable(text: string): string {
  return stripHarnessScaffolding(text.replace(/\s{9,}/g, (run) => (run.includes("\n\n") ? "\n\n" : run.includes("\n") ? "\n" : " ")));
}

export function learnedPieces(message: string, pieces: readonly string[]): string[] {
  const kept = readable(message);
  if (!checkMemoryTaint(kept).safe) return [];
  let from = 0;
  return pieces.filter((piece) => {
    const said = readable(piece);
    const at = kept.indexOf(said, from);
    if (at === -1) return false;
    from = at + said.length;
    return true;
  });
}
