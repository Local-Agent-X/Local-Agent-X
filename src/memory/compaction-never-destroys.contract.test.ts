/**
 * CLASS INVARIANT: no compaction destroys stored history, the user's own
 * included (the owner's decision, 2026-12-29).
 *
 * Two row kinds have stood for a shortened conversation, and they are NOT
 * interchangeable:
 *
 *   summary row     — read back, it DROPS every msg row before it. POST
 *                     /api/compact wrote one until 2026-12-29. Chats compacted
 *                     then still hold it, so it is read and written back.
 *   checkpoint row  — every row stays; only the model's view is shortened. What
 *                     every compaction writes, asked for or not.
 *
 * They differ by one word in a row `kind`, and the failure mode is invisible:
 * a user scrolls up weeks later and their conversation is gone. OpenHands
 * reached the same split independently: their condenser records condensation
 * as an event and never mutates the stored log.
 *
 * So: nothing builds a summary row any more. The compact button's own test
 * (routes/chat/compact-opening-row.test.ts) holds it to the messages.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) { sourceFiles(full, out); continue; }
    if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".test-helper.ts")) out.push(full);
  }
  return out;
}

/** The marker whose presence at messages[0] makes writeSessionLog emit a
 *  history-dropping summary row: by its name, or written out. */
const DESTRUCTIVE_MARKERS = ["COMPACTION_PREFIX", "COMPACTED CONTEXT"];

/** Comments discuss the marker freely; only CODE that reaches for it counts. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

describe("no compaction shortens the transcript", () => {
  it("nothing builds a history-dropping row", () => {
    // Readers of an old chat's summary (retract-last-turn, the session log,
    // append-turn, chat-title) ask isCompactionSummaryText and never hold the marker.
    const ALLOWED = new Set([
      "types.ts", // declares the marker and the check readers use
      "harness-text.ts", // a pattern that takes the marker out of a reply that copied it
    ]);
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file).split(sep).join("/");
      if (ALLOWED.has(rel)) continue;
      // Comments discuss the marker freely — only CODE that reaches for it counts.
      const source = stripComments(readFileSync(file, "utf8"));
      if (DESTRUCTIVE_MARKERS.some((marker) => source.includes(marker))) offenders.push(rel);
    }
    expect(
      offenders,
      `these reach for the history-DROPPING compaction marker: ${offenders.join(", ")}. ` +
        "Compaction uses a checkpoint row (context-manager/checkpoint-history.ts), which keeps every " +
        "message and shortens only what the model is sent. A summary row deletes the user's transcript.",
    ).toEqual([]);
  });

  it("the compact route and the checkpoint never write a chat's messages", () => {
    for (const rel of ["routes/chat/compact-route.ts", "context-manager/checkpoint-history.ts"]) {
      const source = stripComments(readFileSync(join(SRC, rel), "utf8"));
      expect(source, rel).not.toMatch(/\.messages\s*=[^=]|\.messages\.(?:splice|pop|shift|push|unshift|length\s*=)/);
    }
  });

  it("the session log only emits a summary row for a transcript that already leads with one", () => {
    const writers = sourceFiles(SRC).filter((file) => /kind: "summary",/.test(stripComments(readFileSync(file, "utf8"))));
    expect(writers.map((file) => relative(SRC, file).split(sep).join("/"))).toEqual(["memory/session-message-log.ts"]);
    const source = readFileSync(join(SRC, "memory/session-message-log.ts"), "utf8");
    // The guard: a summary row is written ONLY when messages[0] already carries
    // the marker — i.e. the chat was compacted before 2026-12-29.
    expect(source).toContain("const compactionLeader =");
    expect(source).toContain("if (compactionLeader) {");
  });
});
