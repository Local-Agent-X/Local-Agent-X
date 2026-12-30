// GET/POST /api/security/data-guard: the switch behind Settings → Security →
// Account numbers, through to the guard that reads it on the next send.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";
import type { Role } from "../rbac.js";
import { checkOutboundRequest } from "../tools/http-egress-guard.js";
import { handleSecurityDataGuardRoutes } from "./security-data-guard.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-data-guard-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  vi.stubEnv("LAX_DATA_EGRESS_GUARD", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

async function call(method: "GET" | "POST", json?: unknown, role: Role = "operator") {
  let status = 0;
  let body = "";
  const broadcastAll = vi.fn();
  const res = { writeHead: (s: number) => { status = s; }, setHeader: () => {}, end: (b: string) => { body = b; } } as unknown as ServerResponse;
  const req = {
    headers: { "content-type": "application/json" },
    async *[Symbol.asyncIterator]() { if (json !== undefined) yield Buffer.from(JSON.stringify(json)); },
  } as unknown as IncomingMessage;
  await handleSecurityDataGuardRoutes(method, new URL("http://localhost/api/security/data-guard"), req, res, { broadcastAll } as unknown as ServerContext, role);
  return { status, body: JSON.parse(body) as Record<string, unknown>, broadcastAll };
}

const send = () => checkOutboundRequest({ url: "https://shop.example/x", method: "POST", body: "GB29NWBK60161331926819" });

describe("/api/security/data-guard", () => {
  const ASKS = { confirmable: true, meta: { blocked_by: "data-egress-guard" } };

  it("is on until turned off, and each change applies to the next send", async () => {
    expect((await call("GET")).body).toEqual({ enabled: true, held: false });
    expect(send()).toMatchObject(ASKS);
    const off = await call("POST", { enabled: false });
    expect(off.body).toEqual({ ok: true, enabled: false, held: false });
    expect(off.broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { dataEgressGuard: { enabled: false, held: false } } });
    expect(send()).toBeNull();
    await call("POST", { enabled: true });
    expect(send()).toMatchObject(ASKS);
  });

  it("stays on when the saved settings cannot be read", () => {
    writeFileSync(join(dir, "security.json"), "{not json");
    expect(send()).toMatchObject(ASKS);
  });

  it("keeps the other security settings", async () => {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ egressMode: "strict" }));
    await call("POST", { enabled: false });
    expect(JSON.parse(readFileSync(join(dir, "security.json"), "utf-8"))).toEqual({ egressMode: "strict", dataEgressGuard: false });
  });

  it("says when the environment sets it", async () => {
    vi.stubEnv("LAX_DATA_EGRESS_GUARD", "1");
    expect((await call("POST", { enabled: false })).body).toEqual({ ok: true, enabled: true, held: true });
  });

  it("refuses the agent, a read-only caller and anything but true or false, and saves nothing", async () => {
    for (const role of ["agent", "readonly"] as Role[]) expect((await call("POST", { enabled: false }, role)).status).toBe(403);
    const bad = await call("POST", { enabled: "yes" });
    expect(bad.status).toBe(400);
    expect(bad.broadcastAll).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "security.json"))).toBe(false);
  });
});
