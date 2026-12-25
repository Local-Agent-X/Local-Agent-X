/**
 * A made-up memory folder in the shapes LAX writes, with known facts, and the
 * two cuts retired in 2026-12, for the tests that compare cuts and that bring
 * an old index up to date. Everything is seeded, so a run repeats exactly.
 */
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MemoryIndex } from "./index.js";
import type { FileSource } from "./index-memory-file.js";
import type { Chunk, EmbeddingProvider } from "./types.js";
import { HEADING_LINE } from "./chunk-documents.js";
import { chunkText } from "./chunking.js";
import { sha256 } from "./utils.js";

export interface CorpusFact { line: string; heading: string; words: string[] }
export interface CorpusFile { path: string; source: FileSource; text: string; facts: CorpusFact[] }

const SYLLABLES = ["bra", "kel", "tov", "min", "sar", "dul", "pex", "ron", "vash", "lim", "gor", "net", "fli", "cam", "wex", "hod"];
const VERBS = ["ordered", "moved", "replaced", "cancelled", "measured", "painted", "borrowed", "calibrated"];
const FILLER = "after the usual back and forth about price and timing, so the earlier plan no longer applies";

function random(seed: number): () => number {
  let s = seed;
  return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
}

/** `size` files of each kind under `dataDir`/memory. */
export function makeCorpus(dataDir: string, size: number, seed = 7): CorpusFile[] {
  const rand = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];
  const word = () => pick(SYLLABLES) + pick(SYLLABLES) + pick(SYLLABLES);
  const memory = join(dataDir, "memory");
  const files: CorpusFile[] = [];
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

  const fact = (heading: string, render: (said: string) => string): CorpusFact => {
    const words = [word(), pick(VERBS), word()];
    return { heading, words, line: render(`The ${words[0]} was ${words[1]} by ${words[2]} ${rand() < 0.5 ? FILLER : ""}`.trim()) };
  };
  const sections = (names: string[], count: () => number, render: (said: string) => string) => {
    const facts: CorpusFact[] = [];
    const parts = names.map((name) => {
      const own = Array.from({ length: count() }, () => fact(`## ${name}`, render));
      facts.push(...own);
      return `## ${name}\n\n${own.map((f) => f.line).join("\n")}\n`;
    });
    return { facts, body: parts.join("\n") };
  };

  for (let i = 0; i < size; i++) {
    const page = sections(["Facts", "Experience", "Opinions & Preferences"], () => 1 + Math.floor(rand() * 15),
      (said) => `- ${said} — *date unknown* (recorded ${day(i)}) [source: user] (from message m-${Math.floor(rand() * 1e6)})`);
    files.push({ path: join(memory, "bank", "entities", `entity-${i}.md`), source: "entity", facts: page.facts, text: `# Entity ${i}\n\n*Page rebuilt: ${day(i)}*\n\n${page.body}` });

    const entries = Array.from({ length: 5 + Math.floor(rand() * 60) }, (_, n) =>
      fact("", (said) => `[chat-${i}] [${String(Math.floor(n / 6) % 24).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}:00] ${said}`));
    files.push({ path: join(memory, `${day(i)}.md`), source: "daily-log", facts: entries, text: entries.map((f) => `\n${f.line}\n`).join("") });

    const summary = Array.from({ length: 10 }, () => fact("## Key Exchanges", (said) => `- User: ${said}`));
    files.push({ path: join(memory, "session-summaries", `chat-${i}.md`), source: "session-summary", facts: summary,
      text: `# Chat ${i}\n\nDate: ${day(i)}\nMessages: 20\n\n## Key Exchanges\n${summary.map((f) => `${f.line}\n  Agent: noted, ${FILLER}`).join("\n")}\n` });

    const note = sections(["Setup", "Firmware", "Orders", "Open questions"], () => 1 + Math.floor(rand() * 25), (said) => `- ${said}`);
    files.push({ path: join(memory, `note-${i}.md`), source: "personality", facts: note.facts, text: `# Note ${i}\n\n${note.body}` });
  }
  for (const f of files) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.text, "utf-8");
  }
  return files;
}

/** Save a file with a new time on it, so an index pass sees it changed. */
let tick = 0;
export function rewrite(path: string, text: string): void {
  writeFileSync(path, text, "utf-8");
  const at = new Date(Date.now() - 60_000 + ++tick * 10);
  utimesSync(path, at, at);
}

/** Retired: what the sync pass wrote, 1600-character windows overlapping by 320. */
export function retiredWindowCut(path: string, source: string, text: string): Chunk[] {
  return chunkText(text, path, source, 1600, 320, {}) as Chunk[];
}

/** Retired: what the write-through path wrote, sections of up to 3200
 *  characters. A longer one came out as a first piece and then, for each line
 *  after it, everything up to that line again. */
export function retiredSectionCut(path: string, source: string, text: string): Chunk[] {
  const chunks: Chunk[] = [];
  const add = (startLine: number, endLine: number, body: string) =>
    chunks.push({ path, source, startLine, endLine, text: body, hash: sha256(body), metadata: {} });
  const lines = text.split("\n");
  for (let start = 0; start < lines.length;) {
    let end = start + 1;
    while (end < lines.length && !HEADING_LINE.test(lines[end])) end++;
    const section = lines.slice(start, end).join("\n").trim();
    if (section && section.length <= 3200) add(start + 1, end, section);
    else if (section) {
      const own = section.split("\n");
      own.forEach((_, i) => {
        const upTo = own.slice(0, i + 1).join("\n");
        if (upTo.length + 1 >= 3200 || i === own.length - 1) add(start + 1, start + 1 + i, upTo);
      });
    }
    start = end;
  }
  return chunks;
}

/** Index files the way an install before 2026-12 left them: `cut` chunks, all
 *  written at `writtenAt`, and the schema version from before the re-cut. */
export async function indexAsBefore(
  memory: MemoryIndex, files: readonly Pick<CorpusFile, "path" | "source" | "text">[],
  cut: typeof retiredWindowCut, writtenAt: number,
): Promise<void> {
  for (const f of files) await memory.indexChunksIdempotent(cut(f.path, f.source, f.text), f.path, f.source);
  memory["db"].prepare("UPDATE chunks SET updated_at = ?, changed_at = NULL").run(writtenAt);
  memory["db"].prepare("UPDATE meta SET value = '22' WHERE key = 'schema_version'").run();
}

/** Counts what it is asked to embed. The vectors are hashed words: repeatable,
 *  and no measure of meaning, so nothing here says how well vectors recall. */
export function countingEmbedder(): EmbeddingProvider & { texts: number; chars: number } {
  const embed = (text: string) => {
    const v = new Array<number>(16).fill(0.001);
    for (const w of text.toLowerCase().split(/\W+/)) if (w) v[parseInt(sha256(w).slice(0, 4), 16) % 16] += 1;
    return v;
  };
  const provider = {
    name: "fake", model: "hashed-words", dimensions: 16, texts: 0, chars: 0,
    embed: async (text: string) => embed(text),
    embedBatch: async (texts: string[]) => {
      provider.texts += texts.length;
      provider.chars += texts.reduce((n, t) => n + t.length, 0);
      return texts.map(embed);
    },
  };
  return provider;
}

