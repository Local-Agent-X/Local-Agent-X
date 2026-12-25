import { existsSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import type { FileRecord } from "./types.js";
import { isExcludedFromTranscriptSearch } from "./synthetic-sessions.js";

export function getDailyLogPath(memoryDir: string, date?: Date): string {
  const d = date || new Date();
  const dateStr = d.toISOString().split("T")[0];
  return join(memoryDir, `${dateStr}.md`);
}

export function extractDateFromPath(path: string): string | undefined {
  const match = basename(path).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : undefined;
}

/** Which kind of memory a Markdown file in the memory folder's root is, by name. */
export function rootMemoryFileSource(name: string): "mind" | "daily-log" | "personality" {
  // MIND.md was its own source in the pre-May-2026 era; the file is no longer
  // created, but a stray copy left by old sync repos shouldn't index back into
  // the personality stream. Tag as the retired "mind" source so it sorts into
  // the legacy bucket and doesn't poison <user_profile>.
  if (name === "MIND.md") return "mind";
  return /^\d{4}-\d{2}-\d{2}\.md$/.test(name) ? "daily-log" : "personality";
}

export function listMemoryFiles(memoryDir: string): FileRecord[] {
  if (!existsSync(memoryDir)) return [];
  const records: FileRecord[] = [];

  const scanDir = (dir: string, source: string) => {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && entry.name !== "node_modules") {
          let childSource = source;
          if (entry.name === "entities") childSource = "entity";
          else if (entry.name === "session-summaries") childSource = "session-summary";
          scanDir(fullPath, childSource);
        }
      } else if (entry.name.endsWith(".md")) {
        const fileSource = source === "personality" ? rootMemoryFileSource(entry.name) : source;
        try {
          const stat = statSync(fullPath);
          records.push({
            path: fullPath,
            source: fileSource,
            hash: `${stat.mtimeMs}:${stat.size}`,
            mtime: stat.mtimeMs,
            size: stat.size,
          });
        } catch {
        }
      }
    }
  };

  scanDir(memoryDir, "personality");
  return records;
}

export function listSessionFiles(dataDir: string): FileRecord[] {
  const sessDir = join(dataDir, "sessions");
  if (!existsSync(sessDir)) return [];
  const records: FileRecord[] = [];

  const files = readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") && !f.startsWith(".") && !isExcludedFromTranscriptSearch(f));
  for (const file of files) {
    const fullPath = join(sessDir, file);
    try {
      const stat = statSync(fullPath);
      records.push({
        path: fullPath,
        source: "session",
        hash: `${stat.mtimeMs}:${stat.size}`,
        mtime: stat.mtimeMs,
        size: stat.size,
      });
    } catch {
    }
  }

  return records;
}

