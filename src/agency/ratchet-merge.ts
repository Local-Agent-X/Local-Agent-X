/**
 * A shrink-only list merged three ways: a file the repo marks `ratchet` in
 * .gitattributes (.code-size-ratchet, .canonical-drift here). Each entry may
 * only go down or go away (`--tighten` lowers it to what the code measures),
 * so two branches that each tightened different entries conflict in it with
 * no decision to make: the second worker to merge was kept for that alone.
 *
 * Entry by entry, the way mergeJsonValue (worktree-merge-conflicts.ts) does
 * keys: a side that left an entry as the ancestor had it yields to the side
 * that changed it; an entry either side took out is gone (that side proved it
 * fixed); both sides lowering one entry keep the lower number, since each
 * proved its own code fits it and a ratchet never goes up. Anything else both
 * sides changed differently (two notes, a line that is not `key … N`) is a
 * decision, and the merge is refused: the branch is kept, as before.
 *
 * Unlike a generated file, a ratchet is never written afresh: a re-seed would
 * give a file that grew a new, larger entry. A merged tree whose code is
 * bigger than the merged number fails the build's own check, which is right.
 *
 * A line is `key fields… N` with an optional `  # note`: the key is its first
 * token, the number the first `N` or `xN` after it (`path#fn 111`,
 * `name src,desktop x2  # why`). Lines starting with `#` are the header.
 */

type Entries = { header: string[]; order: string[]; lines: Map<string, string> };

function parse(text: string): Entries {
  const header: string[] = [];
  const order: string[] = [];
  const lines = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (line.trimStart().startsWith("#")) { header.push(line); continue; }
    const key = line.trim().split(/\s+/)[0];
    if (!lines.has(key)) order.push(key);
    lines.set(key, line.trim());
  }
  return { header, order, lines };
}

/** The entry's number, or NaN for a line with none. */
function numberOf(line: string): number {
  const fields = line.split(/\s+#\s/)[0].trim().split(/\s+/).slice(1);
  const n = fields.find((f) => /^x?\d+$/.test(f));
  return n ? Number(n.replace(/^x/, "")) : NaN;
}

/** One entry merged; `undefined` is absent, `null` a conflict. */
function mergeEntry(base: string | undefined, ours: string | undefined, theirs: string | undefined): string | undefined | null {
  if (ours === theirs || base === theirs) return ours;
  if (base === ours) return theirs;
  // Both changed it and one took it out: gone, the shrink that went furthest.
  if (ours === undefined || theirs === undefined) return undefined;
  const [o, t] = [numberOf(ours), numberOf(theirs)];
  if (Number.isNaN(o) || Number.isNaN(t) || o === t) return null;
  return o < t ? ours : theirs;
}

/** Theirs' order, with each entry only ours has placed after the one it follows in ours. */
function mergedOrder(ours: Entries, theirs: Entries): string[] {
  const order = [...theirs.order];
  ours.order.forEach((key, i) => {
    if (order.includes(key)) return;
    const after = ours.order.slice(0, i).reverse().find((k) => order.includes(k));
    order.splice(after === undefined ? 0 : order.indexOf(after) + 1, 0, key);
  });
  return order;
}

/** The three-way merge of a ratchet's text; null when it holds a decision. */
export function mergeRatchetText(baseText: string, oursText: string, theirsText: string): string | null {
  const [base, ours, theirs] = [parse(baseText), parse(oursText), parse(theirsText)];
  const same = (a: string[], b: string[]) => a.join("\n") === b.join("\n");
  const header = same(ours.header, theirs.header) || same(base.header, ours.header) ? theirs.header
    : same(base.header, theirs.header) ? ours.header : null;
  if (!header) return null;
  const out: string[] = [];
  for (const key of mergedOrder(ours, theirs)) {
    const line = mergeEntry(base.lines.get(key), ours.lines.get(key), theirs.lines.get(key));
    if (line === null) return null;
    if (line !== undefined) out.push(line);
  }
  return [...header, ...out, ""].join("\n");
}
