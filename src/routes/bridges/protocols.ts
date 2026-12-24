import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeErrorMessage } from "../../server-utils.js";
import { handleProtocolArchiveRoutes, handleProtocolDeleteRoute } from "./protocols/archive-and-delete.js";
import { handleProtocolCreateRoutes, handleProtocolEditRoute } from "./protocols/authoring.js";
import { handleSkillPackRoutes } from "./protocols/skill-packs.js";

export const handleProtocolRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // ── Protocols (reusable workflows: typed packs + bundled SKILL.md + user) ──
  // List endpoint — abbreviated payload for the sidebar (no body, capped triggers).
  if (method === "GET" && url.pathname === "/api/protocols") {
    try {
      const { getAllProtocols } = await import("../../protocols/index.js");
      const catFallback: Record<string, string> = {
        instagram: "Social Media", twitter: "Social Media", facebook: "Social Media", tiktok: "Social Media",
        git: "Developer", deploy: "Developer", test: "Developer", pr: "Developer",
        research: "Research", summarize: "Research",
        email: "Communication", slack: "Communication", discord: "Communication", whatsapp: "Communication",
        smart: "Smart Home", light: "Smart Home",
      };
      function deriveCategory(p: { name: string; category?: string }): string {
        if (p.category) return p.category;
        const n = p.name.toLowerCase();
        for (const [key, cat] of Object.entries(catFallback)) { if (n.includes(key)) return cat; }
        return "General";
      }
      const protocols = getAllProtocols().map((m) => ({
        name: m.name,
        description: m.description,
        triggers: (m.triggers || []).slice(0, 3),
        steps: m.steps?.length ?? 0,
        category: deriveCategory(m),
        tags: m.tags || [],
        source: m.source || { type: "builtin" as const },
        // body deliberately omitted — list payload stays small; UI fetches /:name for full record.
      }));
      json(200, { protocols });
    } catch { json(200, { protocols: [] }); }
    return true;
  }
  // Both answer a GET under /api/protocols/ ("archived", "packs") that the
  // /:name detail route below would otherwise swallow, so they stay above it.
  if (await handleProtocolArchiveRoutes(method, url, req, res, ctx, role)) return true;
  if (await handleSkillPackRoutes(method, url, req, res, ctx, role)) return true;
  // Detail endpoint — full record including body, steps, rules, allowedTools.
  if (method === "GET" && url.pathname.match(/^\/api\/protocols\/[^/]+$/)) {
    const name = decodeURIComponent(url.pathname.split("/").pop()!);
    try {
      const { getAllProtocols } = await import("../../protocols/index.js");
      const protocol = getAllProtocols().find((p) => p.name === name);
      if (!protocol) { json(404, { error: "Protocol not found" }); return true; }
      json(200, { protocol });
    } catch (e) { json(500, { error: safeErrorMessage(e) }); }
    return true;
  }
  if (await handleProtocolCreateRoutes(method, url, req, res, ctx, role)) return true;
  if (await handleProtocolEditRoute(method, url, req, res, ctx, role)) return true;
  if (await handleProtocolDeleteRoute(method, url, req, res, ctx, role)) return true;

  return false;
};
