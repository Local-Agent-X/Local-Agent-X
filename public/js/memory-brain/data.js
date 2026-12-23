// Fetches the memory atlas: one record per memory with its topic id, and the
// topics themselves (name, count, position, links). Uses the shared authed
// apiJson helper — a raw fetch gets 401'd since /api/* requires the bearer token.
// The first call may take several seconds while the server computes the topics;
// it's cached after.

export async function loadAtlas() {
  const r = await window.apiJson('/api/memory/atlas');
  if (!Array.isArray(r.items) || !Array.isArray(r.clusters)) throw new Error(r.error || 'Invalid atlas response');
  return r;
}

export async function loadChunk(id) {
  try {
    return await window.apiJson('/api/memory/chunk?id=' + id);
  } catch {
    return null;
  }
}
