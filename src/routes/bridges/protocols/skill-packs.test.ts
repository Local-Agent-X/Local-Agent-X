/**
 * The skill-pack routes sit under the same /api/protocols/ prefix as the
 * /:name routes. Driven through handleProtocolRoutes so the order that keeps
 * "packs" out of the detail route is pinned along with each response.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../../../server-context.js";

const skills = vi.hoisted(() => ({
  listInstalledSkills: vi.fn(),
  removeInstalledSkill: vi.fn(),
  installSkills: vi.fn(),
  refreshSkill: vi.fn(),
}));
vi.mock("../../../protocols/skills-install.js", () => skills);
vi.mock("../../../protocols/index.js", () => ({ getAllProtocols: () => [{ name: "mine", description: "d" }] }));

import { handleProtocolRoutes } from "../protocols.js";

async function call(method: string, path: string, body = "{}") {
  const req = Object.assign(Readable.from([Buffer.from(body)]), { headers: {}, method }) as unknown as IncomingMessage;
  let status = 0;
  let text = "";
  const res = {
    setHeader() {},
    writeHead(s: number) { status = s; return this; },
    end(chunk?: unknown) { text += String(chunk ?? ""); },
  } as unknown as ServerResponse;
  const handled = await handleProtocolRoutes(method, new URL(`http://test${path}`), req, res, {} as ServerContext, "operator");
  return { handled, status, json: text ? JSON.parse(text) : null };
}

beforeEach(() => { vi.resetAllMocks(); });

describe("skill-pack routes", () => {
  it("GET /packs lists the installed packs; it is not read as a protocol named packs", async () => {
    skills.listInstalledSkills.mockReturnValue([{ name: "a" }]);
    expect(await call("GET", "/api/protocols/packs")).toEqual({ handled: true, status: 200, json: { packs: [{ name: "a" }] } });
  });

  it("any other name still reaches the detail route", async () => {
    expect(await call("GET", "/api/protocols/mine")).toMatchObject({ status: 200, json: { protocol: { name: "mine" } } });
    expect((await call("GET", "/api/protocols/nope")).status).toBe(404);
  });

  it("DELETE /packs/:name decodes the name, and answers 400 when removal throws", async () => {
    skills.removeInstalledSkill.mockReturnValueOnce({ name: "a b", repo: "o/r" });
    expect(await call("DELETE", "/api/protocols/packs/a%20b")).toMatchObject({ status: 200, json: { ok: true, repo: "o/r" } });
    expect(skills.removeInstalledSkill).toHaveBeenCalledWith("a b");
    skills.removeInstalledSkill.mockImplementationOnce(() => { throw new Error("not installed"); });
    expect((await call("DELETE", "/api/protocols/packs/x")).status).toBe(400);
  });

  it("POST /import passes on only well-typed options", async () => {
    skills.installSkills.mockResolvedValue({ installed: [] });
    const body = JSON.stringify({ repo: " o/r ", ref: 7, path: "p", force: "yes", dryRun: true, only: ["a", 1] });
    expect(await call("POST", "/api/protocols/import", body)).toMatchObject({ status: 200, json: { ok: true, installed: [] } });
    expect(skills.installSkills).toHaveBeenCalledWith({
      repo: "o/r", ref: undefined, path: "p", license: undefined, force: false, dryRun: true, only: ["a"],
    });
  });

  it("POST /import refuses a missing repo and invalid JSON before installing", async () => {
    expect(await call("POST", "/api/protocols/import")).toMatchObject({ status: 400, json: { error: "repo is required" } });
    expect(await call("POST", "/api/protocols/import", "{nope")).toMatchObject({ status: 400, json: { error: "Invalid JSON" } });
    expect(skills.installSkills).not.toHaveBeenCalled();
  });

  it("POST /:name/refresh only diffs unless apply is true", async () => {
    skills.refreshSkill.mockResolvedValue({ upToDate: true });
    expect(await call("POST", "/api/protocols/a/refresh")).toMatchObject({ status: 200, json: { ok: true, upToDate: true } });
    expect(skills.refreshSkill).toHaveBeenLastCalledWith("a", { apply: false });
    await call("POST", "/api/protocols/a/refresh", '{"apply":true}');
    expect(skills.refreshSkill).toHaveBeenLastCalledWith("a", { apply: true });
  });

  it("leaves a path outside /api/protocols unhandled", async () => {
    expect((await call("GET", "/api/other")).handled).toBe(false);
  });
});
