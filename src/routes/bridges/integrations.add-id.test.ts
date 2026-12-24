// POST /api/integrations: which ids a new integration may have.
import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";

import { handleIntegrationsRoutes } from "./integrations.js";

type RouteArgs = Parameters<typeof handleIntegrationsRoutes>;

async function call(method: string, path: string, body?: unknown) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {} });
  const res = {
    statusCode: 0,
    body: "",
    setHeader() {},
    writeHead(status: number) { res.statusCode = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  const integrations = { addIntegration: vi.fn(), removeIntegration: vi.fn(() => true) };
  await handleIntegrationsRoutes(
    method, new URL(`http://127.0.0.1${path}`),
    req as unknown as RouteArgs[2], res as unknown as RouteArgs[3], { integrations } as unknown as RouteArgs[4], "agent",
  );
  return { status: res.statusCode, data: JSON.parse(res.body) as unknown, integrations };
}

const add = (id: unknown) => call("POST", "/api/integrations", { id, name: "Acme", baseUrl: "https://api.acme.test" });

describe("adding an integration", () => {
  it.each(["acme", "My-CRM_2", "a".repeat(64)])("takes the id %s, which DELETE also takes", async (id) => {
    const added = await add(id);
    expect(added.status).toBe(200);
    expect(added.integrations.addIntegration).toHaveBeenCalledWith(expect.objectContaining({ id }));
    expect((await call("DELETE", `/api/integrations/${id}`)).status).toBe(200);
  });

  it.each([
    ["a quote and script", "x');alert(1);//"],
    ["markup", "\"><img src=x onerror=alert(1)>"],
    ["a path", "../secrets"],
    ["a space", "my crm"],
    ["a trailing line break", "acme\n"],
    ["65 characters", "a".repeat(65)],
    ["a list that reads as a good id", ["acme"]],
    ["a number", 7],
  ])("refuses %s and stores nothing", async (_label, id) => {
    const { status, data, integrations } = await add(id);
    expect(status).toBe(400);
    expect(data).toEqual({ error: expect.stringContaining("Invalid integration ID") });
    expect(integrations.addIntegration).not.toHaveBeenCalled();
  });
});
