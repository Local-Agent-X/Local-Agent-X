// The update routes are reached through the settings dispatcher. Moving them
// into their own handler once left it imported but never listed, and every
// /api/updates/* request answered 404 (found by the boot check, 2026-11-15).
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../update-progress.js", () => ({ updateProgress: () => ({ mode: "idle", step: null, label: "", percent: 0 }) }));
vi.mock("../../update-staging.js", () => ({ readyUpdate: () => null }));

const applyUpdateNow = vi.hoisted(() => vi.fn(async () => ({ ok: true, fromCommit: "a", toCommit: "b", detail: "done" })));
vi.mock("../../update-service.js", () => ({ applyUpdateNow }));

const { handleSettingsRoutes } = await import("./index.js");
const { checkEndpointAccess } = await import("../../rbac.js");

function fakeRes(): { res: ServerResponse; body: () => string; status: () => number } {
  let status = 0;
  let body = "";
  const res = {
    writeHead: (s: number) => { status = s; return res; },
    setHeader: () => res,
    getHeader: () => undefined,
    end: (b?: string) => { body = b ?? ""; return res; },
    headersSent: false,
  } as unknown as ServerResponse;
  return { res, body: () => body, status: () => status };
}

describe("update routes", () => {
  it("answer through the settings dispatcher", async () => {
    const { res, body, status } = fakeRes();
    const req = { headers: {} } as IncomingMessage;
    const handled = await handleSettingsRoutes("GET", new URL("http://x/api/updates/progress"), req, res, {} as never, "operator" as never);
    expect(handled).toBe(true);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toMatchObject({ mode: "idle", percent: 0 });
  });

  const apply = async (role: string) => {
    applyUpdateNow.mockClear();
    const { res, body, status } = fakeRes();
    await handleSettingsRoutes("POST", new URL("http://x/api/updates/apply"), { headers: {} } as IncomingMessage, res, {} as never, role as never);
    return { status: status(), body: JSON.parse(body()) as { ok: boolean; error?: string } };
  };

  it("installs an update for the desktop page, which carries the operator's token", async () => {
    expect(await apply("operator")).toMatchObject({ status: 200, body: { ok: true } });
    expect(applyUpdateNow).toHaveBeenCalledTimes(1);
  });

  it.each(["user", "readonly", "agent"])("installs nothing for the %s role", async (role) => {
    const r = await apply(role);
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/Only the operator updates the app/);
    expect(applyUpdateNow).not.toHaveBeenCalled();
  });

  it("is refused to the agent before any route runs, in a commanded turn too", () => {
    expect(checkEndpointAccess("agent", "POST", "/api/updates/apply").allowed).toBe(false);
    expect(checkEndpointAccess("agent", "POST", "/api/updates/apply", { commanded: true }).allowed).toBe(false);
    expect(checkEndpointAccess("agent", "GET", "/api/updates/check").allowed).toBe(true);
  });
});
