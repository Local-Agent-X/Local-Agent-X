/** LongMemEval haystack ingestion: one question's sessions into the memory index under test. */

import { chunkConversationPairs } from "./memory/chunking.js";
import type { ChunkMetadata, MemoryIndex } from "./memory/index.js";

export interface HaystackItem {
  question_id: string;
  haystack_dates?: string[];
  haystack_session_ids?: string[];
  haystack_sessions: Array<Record<string, { role: string; content: string }>>;
}

/** Indexes the item's sessions in order and returns the virtual paths indexed, for the caller to remove. */
export async function ingestHaystackSessions(memory: Pick<MemoryIndex, "indexChunks">, item: HaystackItem): Promise<string[]> {
  const sessionPaths: string[] = [];
  for (let si = 0; si < item.haystack_sessions.length; si++) {
    const session = item.haystack_sessions[si];
    const turnKeys = Object.keys(session).sort((a, b) => Number(a) - Number(b));
    const messages = turnKeys.map(k => ({
      role: session[k].role as "user" | "assistant",
      content: session[k].content,
    })).filter(m => m.content && (m.role === "user" || m.role === "assistant"));

    if (messages.length < 2) continue;

    // Use the REAL session ID from the benchmark data
    const realSessionId = item.haystack_session_ids?.[si] || `s${si}`;
    const metadata: ChunkMetadata = {
      source_type: "import",
      session_id: realSessionId,
      date: item.haystack_dates?.[si] || undefined,
    };
    const virtualPath = `bench/${item.question_id}/${realSessionId}`;
    const chunks = chunkConversationPairs(messages, virtualPath, "import", metadata);
    if (chunks.length > 0) {
      await memory.indexChunks(chunks, virtualPath, "import");
      sessionPaths.push(virtualPath);
    }
  }
  return sessionPaths;
}
