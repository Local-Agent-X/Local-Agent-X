import type { RouteHandler } from "../../../server-context.js";
import { jsonResponse, safeParseBody, safeErrorMessage } from "../../../server-utils.js";

export const handleSkillPackRoutes: RouteHandler = async (method, url, req, res, _ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // Installed skill packs (skills-install.ts): repo-pinned SKILL.md folders.
  // "packs" is a reserved protocol name at the HTTP layer, like "archived".
  if (method === "GET" && url.pathname === "/api/protocols/packs") {
    try {
      const { listInstalledSkills } = await import("../../../protocols/skills-install.js");
      json(200, { packs: listInstalledSkills() });
    } catch (e) { json(500, { error: safeErrorMessage(e) }); }
    return true;
  }
  if (method === "DELETE" && url.pathname.match(/^\/api\/protocols\/packs\/[^/]+$/)) {
    const name = decodeURIComponent(url.pathname.split("/").pop()!);
    try {
      const { removeInstalledSkill } = await import("../../../protocols/skills-install.js");
      json(200, { ok: true, ...removeInstalledSkill(name) });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }
  // Install skills from a GitHub repo, pinned to a commit (skills-install.ts).
  if (method === "POST" && url.pathname === "/api/protocols/import") {
    try {
      const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
      const repo = String(body.repo || "").trim();
      if (!repo) { json(400, { error: "repo is required" }); return true; }
      const { installSkills } = await import("../../../protocols/skills-install.js");
      const report = await installSkills({
        repo,
        ref: typeof body.ref === "string" ? body.ref : undefined,
        path: typeof body.path === "string" ? body.path : undefined,
        license: typeof body.license === "string" ? body.license : undefined,
        force: body.force === true,
        dryRun: body.dryRun === true,
        only: Array.isArray(body.only) ? (body.only as unknown[]).filter((x): x is string => typeof x === "string") : undefined,
      });
      json(200, { ok: true, ...report });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }
  // Diff an installed skill against its repo; `apply: true` rewrites it.
  if (method === "POST" && url.pathname.match(/^\/api\/protocols\/[^/]+\/refresh$/)) {
    const name = decodeURIComponent(url.pathname.split("/")[3]);
    try {
      const body = (await safeParseBody(req)) ?? {};
      const { refreshSkill } = await import("../../../protocols/skills-install.js");
      json(200, { ok: true, ...(await refreshSkill(name, { apply: body.apply === true })) });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }

  return false;
};
