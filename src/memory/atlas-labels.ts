// Names the atlas's topics. A topic is named by the words that are common inside
// it and rare elsewhere, counted once per file: a word one long chat repeats is
// that chat's word, not the topic's. What memory writes around a text (role tags,
// provenance tags, page headers, ids, paths) is removed first, or it would win.

import { contentWords } from "./text-utils.js";

// Structural words of the memory format itself: content in a search, never a name.
const CORPUS_STOP = new Set(
  "user assistant chat concise conversation message messages session reply response model system human new one two".split(" "),
);

// A topic word appears in at least this share of the topic's files.
const MIN_SHARE = 0.02;
const MAX_WORD = 20;

const SCAFFOLDING = [
  /<[^>]{1,80}>/g, // <scheduled_task>
  /\[[^\]]{1,400}\]/g, // [user], [source=retained-fact … label="…"]
  /\*Page rebuilt:[^\n]*/g,
  /\*date unknown\*|\(recorded [\d-]+\)|\(confidence: [\d.]+\)|\(no response\)/g,
  /^#+ (?:Key Exchanges|Observations)\s*$/gm,
  /^Date: [\d-]+\s*$/gm,
];

/** The words of one memory that could name its topic, each once. */
export function topicWords(text: string): Set<string> {
  let body = text;
  for (const re of SCAFFOLDING) body = body.replace(re, " ");
  // A run holding a digit, slash, underscore or @ is an id, path or address.
  body = body.split(/\s+/).filter((run) => !/[\d/\\_@]/.test(run)).join(" ");
  return new Set(contentWords(body).filter((w) => w.length <= MAX_WORD && !CORPUS_STOP.has(w)));
}

/** Two forms of one word ("image", "images"): naming a topic with both says it once. */
function sameWord(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return long.startsWith(short) || (short.length > 4 && long.startsWith(short.slice(0, -1)));
}

/**
 * One name per topic. `counts[c]` holds how many of topic c's files use each
 * word, `files[c]` how many files it has. A word scores by the share of the
 * topic's files that use it, times how much larger that is than its share in
 * every other topic. Words are handed out best score first and each only once,
 * so no two topics share one.
 */
export function labelClusters(counts: Array<Map<string, number>>, files: number[], topN: number): string[] {
  const total = new Map<string, number>();
  for (const topic of counts) for (const [word, n] of topic) total.set(word, (total.get(word) || 0) + n);
  const allFiles = files.reduce((a, b) => a + b, 0);

  const scored = counts.flatMap((topic, c) => {
    const own: Array<{ c: number; word: string; score: number }> = [];
    for (const [word, n] of topic) {
      const share = n / files[c];
      if (share < MIN_SHARE) continue;
      const elsewhere = ((total.get(word) || 0) - n + 1) / (allFiles - files[c] + 1);
      const score = share * Math.log(share / elsewhere);
      if (score > 0) own.push({ c, word, score });
    }
    return own;
  }).sort((a, b) => b.score - a.score);

  const names = counts.map((): string[] => []);
  const taken = new Set<string>();
  for (const { c, word } of scored) {
    if (names[c].length === topN || taken.has(word) || names[c].some((w) => sameWord(w, word))) continue;
    names[c].push(word);
    taken.add(word);
  }
  return names.map((words) => words.join(" · ") || "no clear topic");
}
