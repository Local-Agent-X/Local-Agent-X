// Signing in to an AI, signing out and installing its command line are the owner's,
// by every route there is: read off the files, so that a new one is held to it too.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { Role } from "../../../rbac.js";

const reached = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./core-openai.js", () => ({ handleCoreAuthRoutes: reached }));
const { handleAuthRoutes } = await import("./index.js");

const here = dirname(fileURLToPath(import.meta.url));
const source = readdirSync(here).filter((name) => !name.includes(".test.")).map((name) => readFileSync(join(here, name), "utf-8")).join("\n");
const ROUTES = [...source.matchAll(/method === "([A-Z]+)" && url\.pathname === "(\/api\/auth\/[^"]+)"/g)].map(([, method, path]) => ({ method, path }));

async function status(method: string, path: string, role: Role): Promise<number> {
  reached.mockClear();
  const res = { status: 0, writeHead(code: number) { res.status = code; return res; }, setHeader: () => res, end: () => res };
  await handleAuthRoutes(method, new URL(`http://127.0.0.1${path}`), { headers: {} } as never, res as never, {} as never, role);
  return res.status;
}

it("every route that changes a sign-in takes the operator only, and its state is read as before", async () => {
  expect(ROUTES.filter(({ method }) => method === "POST").length).toBeGreaterThan(15);
  for (const { method, path } of ROUTES) {
    for (const role of ["user", "readonly", "agent"] as const) {
      const code = await status(method, path, role);
      expect([code === 403, reached.mock.calls.length], `${role} ${method} ${path}`).toEqual(method === "GET" ? [false, 1] : [true, 0]);
    }
    await status(method, path, "operator");
    expect(reached, path).toHaveBeenCalledOnce();
  }
});
