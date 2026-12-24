import type { RouteHandler } from "../../../server-context.js";
import type { Protocol, ProtocolStep } from "../../../protocols/types.js";
import { jsonResponse, safeParseBody, safeErrorMessage } from "../../../server-utils.js";

/** New user-authored protocols: written from scratch, or forked from an existing one. */
export const handleProtocolCreateRoutes: RouteHandler = async (method, url, req, res, _ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // Create — user-custom protocol. Body: { name, description, body?, triggers?, category?, tags?, steps?, rules? }
  if (method === "POST" && url.pathname === "/api/protocols") {
    try {
      const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
      const { createProtocol } = await import("../../../protocols/builder.js");
      const name = String((body as { name?: string }).name || "").trim();
      if (!name) { json(400, { error: "name is required" }); return true; }
      const p = body as Record<string, unknown>;
      const created = createProtocol({
        name,
        description: String(p.description || ""),
        triggers: Array.isArray(p.triggers) ? (p.triggers as string[]) : [name],
        steps: Array.isArray(p.steps) ? (p.steps as []) : [],
        rules: Array.isArray(p.rules) ? (p.rules as string[]) : [],
        learnablePreferences: Array.isArray(p.learnablePreferences) ? (p.learnablePreferences as string[]) : [],
        body: typeof p.body === "string" ? (p.body as string) : undefined,
        category: typeof p.category === "string" ? (p.category as string) : undefined,
        tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
        // This route IS the user's authoring path (the Protocols tab posts
        // here), so stamp user provenance. Deliberately not settable from the
        // body: an HTTP caller must not be able to forge agent authorship.
        source: { type: "custom", authoredBy: "user", authoredAt: Date.now() },
      });
      json(200, { ok: true, protocol: created });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }
  // Fork — copies a built-in/bundled protocol to user-custom under same or new name.
  if (method === "POST" && url.pathname.match(/^\/api\/protocols\/[^/]+\/fork$/)) {
    const sourceName = decodeURIComponent(url.pathname.split("/")[3]);
    try {
      const body = (await safeParseBody(req)) as { newName?: string } | null;
      const { getAllProtocols } = await import("../../../protocols/index.js");
      const original = getAllProtocols().find((p) => p.name === sourceName);
      if (!original) { json(404, { error: "Source protocol not found" }); return true; }
      const { createProtocol } = await import("../../../protocols/builder.js");
      const newName = (body?.newName?.trim()) || `${sourceName}_mine`;
      // A fork is a NEW user-authored copy: rebuild `source` rather than spread
      // the original's. Upstream identity (repo/commit/license) is carried for
      // attribution; `sourcePath` is dropped on purpose — the fork lives in
      // custom.json, not behind the original SKILL.md file. Authorship is
      // stamped "user" explicitly so forking an agent-authored protocol yields
      // an honest record instead of inheriting "agent" or going unlabelled.
      // `pinned` is NOT inherited: pinning is a decision about one protocol's
      // exemption from auto-archive, not a property of its content.
      const forked = createProtocol({
        ...original,
        name: newName,
        pinned: undefined,
        source: {
          type: "custom",
          repo: original.source?.repo,
          commit: original.source?.commit,
          license: original.source?.license,
          attribution: `forked from ${sourceName}`,
          authoredBy: "user",
          authoredAt: Date.now(),
        },
      });
      json(200, { ok: true, protocol: forked });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }

  return false;
};

export const handleProtocolEditRoute: RouteHandler = async (method, url, req, res, _ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // Edit — user/imported only. Built-in typed packs are read-only; UI must fork first.
  if (method === "PATCH" && url.pathname.match(/^\/api\/protocols\/[^/]+$/)) {
    const name = decodeURIComponent(url.pathname.split("/").pop()!);
    try {
      const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
      const { getAllProtocols } = await import("../../../protocols/index.js");
      const existing = getAllProtocols().find((p) => p.name === name);
      if (!existing) { json(404, { error: "Protocol not found" }); return true; }
      const stype = existing.source?.type ?? "builtin";
      if (stype === "builtin" || stype === "bundled") {
        json(403, { error: "built-in/bundled protocols are read-only — fork to a user copy first" });
        return true;
      }
      const { editProtocol, createProtocol, loadCustomProtocols } = await import("../../../protocols/builder.js");
      // Whitelist at RUNTIME, not just in the type. `body as Partial<...>` is a
      // cast that filters nothing, and both branches below shallow-merge whatever
      // they're handed — so an unfiltered body could rewrite `source` and forge
      // agent authorship over HTTP. Authorship is set by create/fork only.
      // NOTE: this also stops PATCH renaming a record — `editProtocol` honours
      // `updates.name` (builder.ts: `name: updates.name ?? existing.name`), and a
      // rename would strand usage rows, the dedup embedding and the archive, all
      // of which key on name. The UI is unaffected only because `#edit-name` is
      // disabled while editing, so protocolSave always resends the current name.
      // Re-enabling that input means building a real rename path, not widening
      // this list.
      const raw = body as Record<string, unknown>;
      const updates: Partial<Protocol> = {};
      if (typeof raw.description === "string") updates.description = raw.description;
      if (typeof raw.body === "string") updates.body = raw.body;
      if (Array.isArray(raw.triggers)) updates.triggers = raw.triggers as string[];
      if (typeof raw.category === "string") updates.category = raw.category;
      if (Array.isArray(raw.tags)) updates.tags = raw.tags as string[];
      if (Array.isArray(raw.steps)) updates.steps = raw.steps as ProtocolStep[];
      if (Array.isArray(raw.rules)) updates.rules = raw.rules as string[];
      // Imported (SKILL.md) entries don't live in custom-protocols.json yet —
      // first edit promotes them to a custom override. The original SKILL.md
      // file stays on disk so re-import of the upstream is still possible.
      const inCustom = loadCustomProtocols().some((p) => p.name === name);
      if (!inCustom && stype === "imported") {
        const promoted = createProtocol({ ...existing, ...updates, name, source: { type: "custom", attribution: `edited from imported ${name}` } });
        json(200, { ok: true, protocol: promoted });
        return true;
      }
      const updated = editProtocol(name, updates);
      json(200, { ok: true, protocol: updated });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }

  return false;
};
