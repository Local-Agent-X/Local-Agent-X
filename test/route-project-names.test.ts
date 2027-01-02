/**
 * GET /api/project-names: what a paired phone reads to group its chats by
 * project. It carries the id, the name, whether it is a code folder and when it
 * was last used, and nothing else a project holds. POST makes an ordinary project from a name,
 * reads nothing else sent, and answers with its id, name and codeFolder.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../src/server-context.js";
import type { Project } from "../src/agent-store/index.js";
import { parseProjectNames } from "../src/broker-transport/vendor/index.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const broadcastAll = vi.hoisted(() => vi.fn());
vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll }));
const { handleProjectRoutes } = await import("../src/routes/agents/projects.js");

const PROJECTS: Project[] = [
  { id: "proj-a", name: "Shop", description: "private notes", workspace: "C:/clients/shop", agentIds: ["a1"], secretKeys: ["SHOP_KEY"], allowedTools: ["bash"], createdAt: 1, updatedAt: 2 },
  { id: "proj-b", name: "app", description: "", workspace: "C:/work/app", codeFolder: true, agentIds: [], createdAt: 1, updatedAt: 2 },
];

async function request(method: string, projects: unknown[]) {
  const cap = mockResponse();
  const sessionStore = { list: () => [{ id: "c1", projectId: "proj-a", updatedAt: 50 }, { id: "c2", projectId: "proj-a", updatedAt: 70 }, { id: "c3", projectId: "proj-a", updatedAt: 90, removedAt: 90 }] };
  const ctx = { projectStore: { list: () => projects }, sessionStore } as unknown as ServerContext;
  const handled = await handleProjectRoutes(method, new URL("http://test/api/project-names"), mockJsonRequest({}), cap.res, ctx, "user");
  return { handled, cap };
}

describe("GET /api/project-names", () => {
  it("lists every project, code folder or not, by id and name, with when it was last used, and nothing else it holds", async () => {
    // Fields a stored project may hold beyond the type, as an older or newer build wrote them.
    const stored = PROJECTS.map((p) => ({ ...p, instructions: "do not share", files: ["C:/clients/shop/plan.md"] }));
    const { cap } = await request("GET", stored);
    expect(cap.status).toBe(200);
    const body: unknown = JSON.parse(cap.body);
    expect(body).toStrictEqual([
      { id: "proj-a", name: "Shop", codeFolder: false, lastActivityAt: 70 },
      { id: "proj-b", name: "app", codeFolder: true, lastActivityAt: 2 },
    ]);
    // A phone from before the last activity was sent reads the list as it did.
    expect(parseProjectNames(body)).toEqual([{ id: "proj-a", name: "Shop", codeFolder: false }, { id: "proj-b", name: "app", codeFolder: true }]);
  });

  it("is an empty list when there are no projects", async () => {
    const { cap } = await request("GET", []);
    expect(cap.status).toBe(200);
    expect(JSON.parse(cap.body)).toEqual([]);
  });

  it("answers no other method", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect((await request(method, PROJECTS)).handled, method).toBe(false);
    }
  });
});

describe("POST /api/project-names", () => {
  beforeEach(() => broadcastAll.mockClear());

  async function create(body: unknown, projects: Project[] = []) {
    const stored = [...projects];
    const projectStore = {
      findByName: (n: string) => stored.find((p) => p.name.trim().toLowerCase() === n.trim().toLowerCase()) ?? null,
      create: (p: Omit<Project, "id" | "createdAt" | "updatedAt">) => {
        const full: Project = { ...p, id: "proj-new", createdAt: 1, updatedAt: 1 };
        stored.push(full);
        return full;
      },
    };
    const cap = mockResponse();
    await handleProjectRoutes("POST", new URL("http://test/api/project-names"), mockJsonRequest(body), cap.res, { projectStore } as unknown as ServerContext, "user");
    return { status: cap.status, body: JSON.parse(cap.body) as unknown, stored };
  }

  it("makes a project from the trimmed name, answers its name view and tells open tabs", async () => {
    const r = await create({ name: "  Garden  " });
    expect(r.status).toBe(200);
    expect(r.body).toStrictEqual({ id: "proj-new", name: "Garden", codeFolder: false });
    expect(parseProjectNames([r.body])).toEqual([r.body]);
    expect(broadcastAll.mock.calls).toEqual([[{ type: "projects_changed" }]]);
  });

  it("ignores every other field sent", async () => {
    const r = await create({ name: "Garden", id: "proj-mine", description: "x", workspace: "C:/", codeFolder: true, agentIds: ["builtin-ceo"], secretKeys: ["SHOP_KEY"], allowedTools: ["bash"] });
    expect(r.body).toStrictEqual({ id: "proj-new", name: "Garden", codeFolder: false });
    expect(r.stored).toStrictEqual([{ id: "proj-new", name: "Garden", description: "", agentIds: [], createdAt: 1, updatedAt: 1 }]);
  });

  it("refuses a taken name without the project that holds it", async () => {
    const r = await create({ name: " shop " }, PROJECTS);
    expect(r.status).toBe(409);
    expect(r.body).toStrictEqual({ error: "Project name 'shop' already exists" });
    expect(r.stored).toEqual(PROJECTS);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("refuses a missing, empty, non-text or overlong name", async () => {
    for (const body of [null, [], {}, { name: "" }, { name: "  \t " }, { name: 7 }, { name: ["Garden"] }, { name: "x".repeat(81) }]) {
      const r = await create(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body).toStrictEqual({ error: expect.any(String) });
      expect(r.stored).toEqual([]);
    }
    expect(broadcastAll).not.toHaveBeenCalled();
    expect((await create({ name: "x".repeat(80) })).status).toBe(200);
  });
});
