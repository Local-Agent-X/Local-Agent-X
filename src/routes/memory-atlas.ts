/**
 * What the memory atlas view draws: the map of records and their topics, one
 * record opened from it, and the identity card on its Core node.
 *
 *   GET /api/memory/atlas?limit= | identity | chunk?id=
 */
import type { RouteHandler } from "../server-context.js";
import { jsonResponse } from "../server-utils.js";
import { readIdentityProfile, humanizeSlug } from "../memory/identity-profile.js";

export const handleMemoryAtlasRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === "/api/memory/atlas") {
    const raw = parseInt(url.searchParams.get("limit") || "40000", 10);
    const limit = Math.min(40000, Math.max(1, Number.isFinite(raw) ? raw : 40000));
    const recs = ctx.memoryIndex.atlasRecords(limit);
    const layout = await ctx.memoryIndex.atlasLayout();
    if (!layout) {
      // No layout yet (e.g. no embeddings) — return the records without topics.
      json(200, { total: recs.total, clusters: [], items: recs.items, edges: [] });
      return true;
    }
    const byId = new Map(recs.items.map((it) => [it.id, it]));
    const items = [];
    for (let i = 0; i < layout.ids.length; i++) {
      const it = byId.get(layout.ids[i]);
      if (!it) continue;
      items.push({ ...it, cluster: layout.cluster[i] });
    }
    json(200, { total: recs.total, clusters: layout.clusters, items, edges: layout.edges });
    return true;
  }

  // Identity profile for the Core node (the agent's ID card / dossier): the
  // parsed view of IDENTITY/HEART/USER, plus the "network" of known associates
  // (top entities) and registry totals for the footer.
  if (method === "GET" && url.pathname === "/api/memory/identity") {
    const profile = await readIdentityProfile(ctx.memoryIndex.getMemoryDir());
    const stats = ctx.memoryIndex.getStats();
    const associates = ctx.memoryIndex
      .topEntities(8)
      .map((e) => ({ name: humanizeSlug(e.slug), mentions: e.mentions }));
    json(200, {
      ...profile,
      network: { associates, total: stats.totalEntities },
      memories: stats.totalChunks,
    });
    return true;
  }

  if (method === "GET" && url.pathname === "/api/memory/chunk") {
    const id = parseInt(url.searchParams.get("id") || "", 10);
    if (!Number.isFinite(id)) { json(400, { error: "id parameter required" }); return true; }
    const chunk = ctx.memoryIndex.atlasChunk(id);
    if (!chunk) { json(404, { error: "not found" }); return true; }
    json(200, chunk);
    return true;
  }

  return false;
};
