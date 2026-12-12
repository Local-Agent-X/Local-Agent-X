import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { atomicWriteFileSync } from "../../util/json-store.js";
import { join } from "node:path";

import { createLogger } from "../../logger.js";
import { unionMerge } from "../mirror.js";
import { writeMemorySafely, MemoryWriteBlocked } from "../../memory/write-safely.js";
import { createInternalMemoryContext } from "../../memory/promotion-gate.js";
import { checkMemoryTaint } from "../../sanitize.js";
import { readSyncedNotes, recordSyncedNotes } from "../synced-notes.js";
import { forgetNoteBase, mergeNote, readNoteBase, recordNoteBase } from "../note-merge.js";

const logger = createLogger("sync.pull-files.memory");

export function pullMemoryDir(dataDir: string, syncDir: string): void {
  const syncMemDir = join(syncDir, "memory");
  const memDir = join(dataDir, "memory");
  if (!existsSync(memDir)) mkdirSync(memDir, { recursive: true });

  const remoteMemFiles = new Set<string>();
  if (existsSync(syncMemDir)) {
    // Daily chat archives (YYYY-MM-DD.md) are auto-generated transcripts
    // of the user's own conversations — already inside the trust boundary
    // when they were created. Skip taint checks on them or the filter
    // false-positives on the agent's own defensive responses (where the
    // agent quoted `<system>` tags or `<<<EXTERNAL_UNTRUSTED_CONTENT>>>`
    // markers from an injection attempt it caught). User-curated notes
    // with any other filename still get checked.
    const isDailyChatArchive = (name: string): boolean => /^\d{4}-\d{2}-\d{2}\.md$/.test(name);

    // Retired memory files that must not be pulled back — pairs with the
    // SYNC_SKIP_MEMORY_FILES set in push-files.ts. MIND.md was replaced by
    // the indexed Facts DB; pulling it back would resurrect old content
    // (the local→remote union-merge stripping doesn't help if a stale
    // remote still has the file).
    const SYNC_SKIP_MEMORY_FILES = new Set(["MIND.md"]);

    // Provenance: the sync repo is the user's OWN private repo across their own
    // devices. A curated note here is first-party — authored on a trusted device
    // and already cleared the strict 0.3 memory gate when memory_save first wrote
    // it. Re-gating at 0.3 on pull is double-jeopardy and false-positives on
    // benign prose (a name like "Dan", "run `tsc`", "act as a partner"). Pull
    // notes through at a raised threshold so only catastrophic content (≥0.9:
    // leaked EXTERNAL_UNTRUSTED markers, "ignore all previous instructions",
    // "you are now a…") is still rejected. Daily archives bypass the gate
    // entirely (below); notes keep this 0.9 backstop because they're where
    // pasted external content could legitimately land.
    const SYNC_TRUSTED_THRESHOLD = 0.9;

    for (const f of readdirSync(syncMemDir)) {
      if (!f.endsWith(".md")) continue;
      if (SYNC_SKIP_MEMORY_FILES.has(f)) continue;
      remoteMemFiles.add(f);
      const syncContent = readFileSync(join(syncMemDir, f), "utf-8");
      const localPath = join(memDir, f);
      // Each side's changes since the base both started from (note-merge.ts).
      const merged = existsSync(localPath)
        ? mergeNote({
            note: f,
            base: readNoteBase(dataDir, f),
            local: readFileSync(localPath, "utf-8"),
            remote: syncContent,
            unionFallback: unionMerge,
          })
        : syncContent;

      if (isDailyChatArchive(f)) {
        // Trust-boundary content — write through unchanged, preserves prior behavior.
        atomicWriteFileSync(localPath, merged);
        recordNoteBase(dataDir, f, syncContent);
        continue;
      }

      const taint = checkMemoryTaint(merged);
      if (taint.injectionScore >= SYNC_TRUSTED_THRESHOLD) {
        logger.warn(`[sync] Rejected ${f}: ${taint.reason ?? "external content failed curated sync classification"}`);
        continue;
      }

      try {
        writeMemorySafely({
          content: merged,
          source: "sync",
          target: localPath,
          threshold: SYNC_TRUSTED_THRESHOLD,
          mode: "overwrite",
          promotion: createInternalMemoryContext(
            merged,
            localPath,
            "sync:curated-memory-file",
          ),
        });
        // Only a copy that took the repo's version in moves the base: a
        // rejected pull leaves it, so the next pull merges those changes again.
        recordNoteBase(dataDir, f, syncContent);
      } catch (e) {
        if (e instanceof MemoryWriteBlocked) {
          logger.warn(`[sync] Rejected ${f}: ${e.reason}`);
          continue;
        }
        throw e;
      }
    }

    // Delete-reconciliation lives INSIDE the syncMemDir-exists guard. A
    // MISSING remote memory dir is not an empty manifest — it means the remote
    // has no memory state yet (fresh/empty sync repo). Reconciling against it
    // deleted every local note before the first push ever ran.
    //
    // Absent from the remote is not enough either: a note written here and
    // not yet pushed is absent too. Only a note the repo held at this
    // machine's last push or pull was removed elsewhere (synced-notes.ts).
    const synced = readSyncedNotes(dataDir);
    for (const f of readdirSync(memDir)) {
      if (f.endsWith(".md") && !remoteMemFiles.has(f) && synced?.has(f)) {
        logger.info(`[sync] Deleting ${f} (removed from remote)`);
        unlinkSync(join(memDir, f));
        forgetNoteBase(dataDir, f);
      }
    }
    recordSyncedNotes(dataDir, remoteMemFiles);
  }
}
