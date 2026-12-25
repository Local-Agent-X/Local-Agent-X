/** The shortest piece of a file that says a text carries it. */
export const MIN_PIECE = 8;

/** Pieces of a file, found in a text in one pass: filed under their first
 *  characters, then by length, so neither many pieces nor many that start
 *  alike multiply the cost. */
export class Pieces {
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
