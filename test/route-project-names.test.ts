/**
 * GET /api/project-names: what a paired phone reads to group its chats by
 * project. It carries the id, the name and whether it is a code folder, and
 * nothing else a project holds.
 */
import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../src/server-context.js";
import type { Project } from "../src/agent-store/index.js";
import { parseProjectNames } from "../src/broker-transport/vendor/index.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));
const { handleProjectRoutes } = await import("../src/routes/agents/projects.js");

const PROJECTS: Project[] = [
  { id: "proj-a", name: "Shop", description: "private notes", workspace: "C:/clients/shop", agentIds: ["a1"], secretKeys: ["SHOP_KEY"], allowedTools: ["bash"], createdAt: 1, updatedAt: 2 },
  { id: "proj-b", name: "app", description: "", workspace: "C:/work/app", codeFolder: true, agentIds: [], createdAt: 1, updatedAt: 2 },
];

async function request(method: string, projects: unknown[]) {
  const cap = mockResponse();
  const ctx = { projectStore: { list: () => projects } } as unknown as ServerContext;
  const handled = await handleProjectRoutes(method, new URL("http://test/api/project-names"), mockJsonRequest({}), cap.res, ctx, "user");
  return { handled, cap };
}

describe("GET /api/project-names", () => {
  it("lists every project, code folder or not, as id, name and codeFolder only", async () => {
    // Fields a stored project may hold beyond the type, as an older or newer build wrote them.
    const stored = PROJECTS.map((p) => ({ ...p, instructions: "do not share", files: ["C:/clients/shop/plan.md"] }));
    const { cap } = await request("GET", stored);
    expect(cap.status).toBe(200);
    const body: unknown = JSON.parse(cap.body);
    expect(body).toStrictEqual([
      { id: "proj-a", name: "Shop", codeFolder: false },
      { id: "proj-b", name: "app", codeFolder: true },
    ]);
    expect(parseProjectNames(body)).toEqual(body);
  });

  it("is an empty list when there are no projects", async () => {
    const { cap } = await request("GET", []);
    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.body)).toEqual([]);
  });

  it("answers no other method", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      expect((await request(method, PROJECTS)).handled, method).toBe(false);
    }
  });
});
