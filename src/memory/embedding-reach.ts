import type { Chunk, EmbeddingProvider } from "./types.js";
import { isPrivateSession, privateSessionIds, privateSessionInScope } from "../session/private-session.js";

// Which chunks a provider may be handed to embed. A project document is the
// user's file, so its text goes only to an embedder running on this machine:
// with a cloud provider it is indexed for keyword search alone. So is a private
// chat's transcript (session/private-session.ts). Every path
// that embeds chunks (first index, the background re-embed after an outage or
// a provider switch) asks here, so a switch to a cloud provider never ships
// either out on the re-embed pass.

export function mayEmbed(provider: EmbeddingProvider, source: string, sessionId?: string): boolean {
  return provider.onBox === true || (source !== "project-doc" && !isPrivateSession(sessionId));
}

/** The chunks of `source` that `provider` may embed. */
export function embeddableChunks(provider: EmbeddingProvider, source: string, chunks: Chunk[]): Chunk[] {
  return chunks.filter((c) => mayEmbed(provider, source, c.metadata?.session_id));
}

/** Whether `provider` gives no vectors to the work now running: a private chat's,
 *  with an embedder off this machine (embedding-providers/local-only-guard.ts).
 *  It refuses rather than fails, and serves the next chat, so nothing is gained
 *  by trying it again and nothing should be rewritten to do without it. */
export function withholdsFromThisWork(provider: EmbeddingProvider | null): boolean {
  return !!provider && provider.onBox !== true && privateSessionInScope() !== null;
}

/** SQL fragment (leading AND) narrowing `chunks` to rows `provider` may embed. */
export function embeddableChunksWhere(provider: EmbeddingProvider): string {
  if (provider.onBox === true) return "";
  // Session ids hold no quote (isPinnableSessionId), so they stand in the SQL as they are.
  const ids = privateSessionIds().map((id) => `'${id}'`).join(",");
  return ` AND source <> 'project-doc'${ids ? ` AND (session_id IS NULL OR session_id NOT IN (${ids}))` : ""}`;
}
