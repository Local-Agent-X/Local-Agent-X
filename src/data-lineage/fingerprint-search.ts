/**
 * Data Lineage — which recorded lists have a window in a text (stateless)
 *
 * The text is read one window at a time and none of its windows is kept: what
 * is held is an index of the RECORDED fingerprints, and one normalized copy of
 * the view being read. A list recorded in this process is looked for by its
 * window keys (window-keys.ts), so few windows are hashed. A list without keys
 * is looked for by hashing every window.
 */

import { normalizeForFingerprint, windowDigest } from "./fingerprint.js";
import { keysOf, SHINGLE_WIDTH, WindowKeys } from "./window-keys.js";

const NONE = -1;

/** The lists not found yet, by their place in the question. */
class Waiting {
  readonly found: boolean[];
  count: number;

  constructor(lists: ReadonlyArray<readonly string[]>) {
    this.found = lists.map(() => false);
    this.count = lists.filter((list) => list.length > 0).length;
  }

  mark(list: number): boolean {
    if (this.found[list]) return false;
    this.found[list] = true;
    this.count--;
    return true;
  }
}

/** Texts up to this many characters are read once beforehand, for WantedKeys. */
const SHORT_TEXT = 1 << 19;

/** Which recorded keys a short text can match at all: a fixed number of bits,
 *  set from the text's own keys. Most calls ask about a sentence or an address,
 *  and for them this leaves next to nothing of a long record to index. */
class WantedKeys {
  private static readonly MASK = (1 << 22) - 1;
  private readonly bits = new Int32Array((WantedKeys.MASK + 1) / 32);

  constructor(texts: readonly string[]) {
    for (const text of texts) {
      const keys = new WindowKeys();
      for (let end = 0; end < text.length; end++) {
        const bit = keys.advance(text, end) & WantedKeys.MASK;
        if (end >= SHINGLE_WIDTH - 1) this.bits[bit >>> 5] |= 1 << (bit & 31);
      }
    }
  }

  has(key: number): boolean {
    const bit = key & WantedKeys.MASK;
    return (this.bits[bit >>> 5] & (1 << (bit & 31))) !== 0;
  }
}

/**
 * Lists that have keys. One node per distinct window, chained by key; the lists
 * that recorded that window hang off its node. So a window that matches
 * nothing passes the few nodes that share its slot, however many lists
 * recorded the same passage, and a node leaves its chain the first time it is
 * matched, so a passage repeated in the text is answered once.
 */
class KeyedLists {
  /** One bit per key slot, small enough to stay in the processor's cache: most
   *  windows are passed over on it alone. */
  readonly bits: Int32Array;
  readonly bitMask: number;
  private readonly mask: number;
  private readonly heads: Int32Array;
  private readonly nextNode: Int32Array;
  private readonly nodeKey: Uint32Array;
  /** The next record of the same window, or NONE. */
  private readonly nextRecord: Int32Array;
  private readonly listOf: Int32Array;
  /** Where in its list a record's fingerprint is. */
  private readonly placeOf: Int32Array;

  constructor(private readonly lists: ReadonlyArray<readonly string[]>, places: readonly number[], wanted: WantedKeys | null) {
    let total = 0;
    for (const at of places) {
      if (!wanted) total += lists[at].length;
      else for (const key of keysOf(lists[at])!) if (wanted.has(key)) total++;
    }
    let slots = 1024;
    while (slots < total) slots *= 2;
    this.mask = slots - 1;
    this.heads = new Int32Array(slots).fill(NONE);
    this.bitMask = slots * 16 - 1;
    this.bits = new Int32Array(slots / 2);
    this.nextNode = new Int32Array(total);
    this.nodeKey = new Uint32Array(total);
    this.nextRecord = new Int32Array(total).fill(NONE);
    this.listOf = new Int32Array(total);
    this.placeOf = new Int32Array(total);
    let record = 0;
    for (const at of places) {
      const keys = keysOf(lists[at])!;
      for (let place = 0; place < keys.length; place++) {
        if (!wanted || wanted.has(keys[place])) this.add(record++, keys[place], at, place);
      }
    }
  }

  private add(record: number, key: number, list: number, place: number): void {
    this.listOf[record] = list;
    this.placeOf[record] = place;
    const slot = key & this.mask;
    const bit = key & this.bitMask;
    this.bits[bit >>> 5] |= 1 << (bit & 31);
    for (let node = this.heads[slot]; node !== NONE; node = this.nextNode[node]) {
      if (this.nodeKey[node] !== key || this.fingerprint(node) !== this.fingerprint(record)) continue;
      this.nextRecord[record] = this.nextRecord[node];
      this.nextRecord[node] = record;
      return;
    }
    this.nodeKey[record] = key;
    this.nextNode[record] = this.heads[slot];
    this.heads[slot] = record;
  }

  private fingerprint(record: number): string {
    return this.lists[this.listOf[record]][this.placeOf[record]];
  }

  /** Mark the lists that recorded the window of `text` at `start`. */
  match(key: number, text: string, start: number, waiting: Waiting): void {
    const slot = key & this.mask;
    let before = NONE;
    let digest: string | undefined;
    for (let node = this.heads[slot]; node !== NONE; before = node, node = this.nextNode[node]) {
      if (this.nodeKey[node] !== key) continue;
      digest ??= windowDigest(text.slice(start, start + SHINGLE_WIDTH));
      if (this.fingerprint(node) !== digest) continue;
      for (let record = node; record !== NONE; record = this.nextRecord[record]) waiting.mark(this.listOf[record]);
      if (before === NONE) this.heads[slot] = this.nextNode[node];
      else this.nextNode[before] = this.nextNode[node];
      return;
    }
  }

  search(text: string, waiting: Waiting): void {
    const { bits, bitMask } = this;
    const keys = new WindowKeys();
    for (let end = 0; end < text.length; end++) {
      const key = keys.advance(text, end);
      const bit = key & bitMask;
      if (end < SHINGLE_WIDTH - 1 || (bits[bit >>> 5] & (1 << (bit & 31))) === 0) continue;
      this.match(key, text, end - SHINGLE_WIDTH + 1, waiting);
      if (waiting.count === 0) return;
    }
  }
}

/** Lists without keys, by fingerprint. */
class UnkeyedLists {
  private readonly listsOf = new Map<string, number[]>();
  private left: number;

  constructor(lists: ReadonlyArray<readonly string[]>, places: readonly number[]) {
    this.left = places.length;
    for (const at of places) {
      for (const fingerprint of lists[at]) {
        const holders = this.listsOf.get(fingerprint);
        if (holders) holders.push(at);
        else this.listsOf.set(fingerprint, [at]);
      }
    }
  }

  search(text: string, waiting: Waiting): void {
    for (let start = 0; this.left > 0 && start + SHINGLE_WIDTH <= text.length; start++) {
      const digest = windowDigest(text.slice(start, start + SHINGLE_WIDTH));
      const holders = this.listsOf.get(digest);
      if (!holders) continue;
      for (const at of holders) if (waiting.mark(at)) this.left--;
      this.listsOf.delete(digest);
    }
  }
}

/** For each recorded list, in order: is any of its fingerprints a window of any
 *  of these views? Every window of every view is read, until all are found.
 *  Views not yet made (no array) are taken one at a time, as they are needed. */
export function listsFoundIn(lists: ReadonlyArray<readonly string[]>, views: readonly string[] | Iterable<string>): boolean[] {
  const waiting = new Waiting(lists);
  if (waiting.count === 0) return waiting.found;
  const holding = lists.map((_, at) => at).filter((at) => lists[at].length > 0);
  const keyed = holding.filter((at) => keysOf(lists[at]) !== undefined);
  const unkeyed = holding.filter((at) => keysOf(lists[at]) === undefined);
  const short = Array.isArray(views) && views.reduce((sum: number, view: string) => sum + view.length, 0) <= SHORT_TEXT;
  const wanted = short && keyed.length > 0 ? new WantedKeys(views.map(normalizeForFingerprint)) : null;
  const searches = [
    ...(keyed.length > 0 ? [new KeyedLists(lists, keyed, wanted)] : []),
    ...(unkeyed.length > 0 ? [new UnkeyedLists(lists, unkeyed)] : []),
  ];
  for (const view of views) {
    const text = normalizeForFingerprint(view);
    for (const search of searches) search.search(text, waiting);
    if (waiting.count === 0) break;
  }
  return waiting.found;
}
