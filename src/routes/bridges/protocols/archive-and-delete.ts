import type { RouteHandler } from "../../../server-context.js";
import { jsonResponse, safeErrorMessage } from "../../../server-utils.js";

/** The archive over HTTP: what is in it, and restoring from it. */
export const handleProtocolArchiveRoutes: RouteHandler = async (method, url, req, res, _ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // Archived list — the read half of the recoverable delete. MUST stay above the
  // /:name detail route in ../protocols.ts, whose regex would otherwise swallow this path;
  // "archived" is therefore a reserved protocol name at the HTTP layer.
  if (method === "GET" && url.pathname === "/api/protocols/archived") {
    try {
      const { loadArchived } = await import("../../../protocols/archive.js");
      const archived = loadArchived().map((r) => ({
        name: r.protocol.name,
        description: r.protocol.description,
        triggers: (r.protocol.triggers || []).slice(0, 3),
        steps: r.protocol.steps?.length ?? 0,
        category: r.protocol.category,
        tags: r.protocol.tags || [],
        // Archive only ever holds custom-tier records (archiveProtocol reads
        // custom.json), so the fallback matches what the loader would stamp.
        source: r.protocol.source || { type: "custom" as const },
        archivedTs: r.archivedTs,
        reason: r.reason,
      }));
      json(200, { archived });
    } catch (e) { json(500, { error: safeErrorMessage(e) }); }
    return true;
  }
  // Unarchive — the undo half of the default (soft) delete. Without this the
  // archive is only reachable from agent tools, so the user's undo doesn't
  // exist in the UI.
  //
  // `?archivedTs=` picks WHICH version to restore. The archive keeps every
  // archived version of a name (see archive.ts), and GET /api/protocols/archived
  // already returns one row per version stamped with `archivedTs` — so without
  // this parameter the UI can render three cards for a name and restore the
  // newest whichever one the user clicked. Omitted still means newest, matching
  // unarchiveProtocol()'s default and protocol(action:'unarchive').
  if (method === "POST" && url.pathname.match(/^\/api\/protocols\/[^/]+\/unarchive$/)) {
    const name = decodeURIComponent(url.pathname.split("/")[3]);
    try {
      const rawTs = url.searchParams.get("archivedTs");
      let archivedTs: number | undefined;
      if (rawTs !== null && rawTs !== "") {
        const parsed = Number(rawTs);
        if (!Number.isFinite(parsed)) { json(400, { ok: false, error: "archivedTs must be a number" }); return true; }
        archivedTs = parsed;
      }
      const { unarchiveProtocol } = await import("../../../protocols/archive.js");
      const { restored, error } = unarchiveProtocol(name, { archivedTs });
      if (error) {
        // Nothing to restore — the name isn't archived, or no version carries
        // that stamp — is a 404. A live name collision is a conflict the caller
        // resolves by archiving (now non-destructive) or removing the live copy.
        json(/not archived|no archived version/.test(error) ? 404 : 409, { ok: false, error });
        return true;
      }
      json(200, { ok: true, protocol: restored });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }

  return false;
};

export const handleProtocolDeleteRoute: RouteHandler = async (method, url, req, res, _ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // Delete — user/imported only.
  if (method === "DELETE" && url.pathname.match(/^\/api\/protocols\/[^/]+$/)) {
    const name = decodeURIComponent(url.pathname.split("/").pop()!);
    try {
      const { getAllProtocols } = await import("../../../protocols/index.js");
      const existing = getAllProtocols().find((p) => p.name === name);
      if (!existing) { json(404, { error: "Protocol not found" }); return true; }
      const stype = existing.source?.type ?? "builtin";
      if (stype === "builtin" || stype === "bundled") {
        json(403, { error: "built-in/bundled protocols cannot be deleted — they're vendored. Override locally instead." });
        return true;
      }
      // Mirror the protocol tool's delete semantics: ?permanent=true hard-deletes,
      // default soft-archives (recoverable via POST /api/protocols/:name/unarchive
      // or protocol(action:"unarchive")).
      // Both paths only reach custom.json. An `imported` SKILL.md that has never
      // been edited isn't in there yet, so both would no-op — reported honestly
      // as 409 rather than a 200 the UI shows as success.
      const permanent = url.searchParams.get("permanent") === "true";
      if (permanent) {
        const { deleteProtocol } = await import("../../../protocols/builder.js");
        const ok = deleteProtocol(name);
        if (!ok) {
          json(409, { ok: false, mode: "permanent", error: `"${name}" isn't in the editable catalog — edit it once to promote it, then delete.` });
          return true;
        }
        json(200, { ok: true, mode: "permanent" });
      } else {
        const { archiveProtocol } = await import("../../../protocols/archive.js");
        const reason = url.searchParams.get("reason") || undefined;
        // An existing archive record for this name is NOT a conflict: the archive
        // is versioned, so archiveProtocol() appends a second record and the two
        // are told apart by `archivedTs`. This route used to refuse with a 409,
        // because the primitive resolved the clash by hard-deleting the live copy
        // without archiving it. It no longer does, and the refusal outlived the
        // hazard — it left the UI with a dead end (archive → 409, unarchive → 409,
        // permanent delete → the content is gone) on a state the agent reaches
        // routinely, since createProtocol only rejects collisions against the LIVE
        // catalog. null now means exactly one thing: not in custom.json.
        if (archiveProtocol(name, reason) === null) {
          json(409, { ok: false, mode: "archived", error: `"${name}" isn't in the editable catalog — only user-custom protocols can be archived.` });
          return true;
        }
        json(200, { ok: true, mode: "archived" });
      }
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }

  return false;
};
