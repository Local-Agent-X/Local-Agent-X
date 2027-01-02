// The team routes that set work going take the owner's sign-in and no lesser
// one. The desktop page and the phone's tunnel both carry it ("operator"); the
// phone reaches an agent's notes and none of the role or team routes.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Role } from "../../rbac.js";
import type { RouteHandler, ServerContext } from "../../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-team-roles-"));
const { handleAgentRoutes } = await import("./handlers.js");
const { isDeviceAllowedRequest } = await import("../../broker-transport/device-paths.js");

type Args = Parameters<RouteHandler>;
async function status(method: string, path: string, role: Role): Promise<number> {
  const req = Object.assign(Readable.from([Buffer.from("{}")]), { headers: {} });
  const res = { status: 0, writeHead(code: number) { res.status = code; return res; }, end() { return res; } };
  const none = { get: () => undefined, list: () => [], create: () => ({}), update: () => undefined, delete: () => false };
  const ctx = { agentTemplateStore: none, projectStore: none, broadcastAll: () => {} } as unknown as ServerContext;
  await handleAgentRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  return res.status;
}

const WORK: Array<[string, string]> = [
  ["PATCH", "/api/projects/p1/rosters/a1"],
  ["POST", "/api/agents/templates"],
  ["PUT", "/api/agents/templates/t1"],
  ["DELETE", "/api/agents/templates/t1"],
  ["POST", "/api/agents/templates/t1/hire"],
  ["POST", "/api/agents/templates/t1/fire"],
  ["POST", "/api/agents/templates/t1/spawn"],
  ["POST", "/api/personal-agents/a1/inbox"],
];

describe("routes that set agents to work", () => {
  it.each(WORK)("%s %s takes the operator only", async (method, path) => {
    for (const role of ["user", "readonly", "agent"] as const) expect(await status(method, path, role), role).toBe(403);
    expect(await status(method, path, "operator")).not.toBe(403);
  });

  it("leaves reading the roles to any sign-in", async () => {
    expect(await status("GET", "/api/agents/templates", "user")).toBe(200);
  });

  it("the phone reaches the notes, with the operator's sign-in, and no role or team route", () => {
    for (const [method, path] of WORK) expect(isDeviceAllowedRequest(method, path), path).toBe(path.endsWith("/inbox"));
  });
});
