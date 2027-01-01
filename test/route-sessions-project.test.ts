// PATCH /api/sessions/<id> { projectId } files a chat under a project or, with
// null, takes it out, without waiting for the chat's next message.
import { afterEach, describe, expect, it, vi } from "vitest";

import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import type { ServerContext } from "../src/server-context.js";
import { _resetSessionProjectsForTest, getSessionProject, setSessionProject } from "../src/session/project.js";
import type { Session } from "../src/types.js";
import { handleSessionRoutes } from "../src/routes/sessions.js";

function setup(projectId?: string) {
  const live = { id: "chat-1", title: "Beds", messages: [], createdAt: 1, updatedAt: 2, projectId } as Session;
  if (projectId) setSessionProject(live.id, projectId);
  const saveSession = vi.fn(async () => {});
  const getOrCreateSession = vi.fn(() => live);
  const ctx = {
    sessionStore: { load: (id: string) => (id === live.id ? { ...live } : null) },
    projectStore: { get: (id: string) => (id === "proj-b" ? { id } : id === "proj-code" ? { id, name: "shop", codeFolder: true } : null) },
    getOrCreateSession, saveSession,
  } as unknown as ServerContext;
  const patch = async (body: unknown, id = live.id) => {
    const res = mockResponse();
    await handleSessionRoutes("PATCH", new URL(`http://127.0.0.1/api/sessions/${id}`), mockJsonRequest(body), res.res, ctx, "operator");
    return { status: res.status, body: JSON.parse(res.body) };
  };
  return { live, saveSession, getOrCreateSession, patch };
}

afterEach(() => _resetSessionProjectsForTest());

describe("PATCH /api/sessions/<id> with a projectId", () => {
  it("null takes the live chat out of its project, for its tools too, and leaves the rest", async () => {
    const s = setup("proj-a");
    const filedAt = expect.any(Number);
    expect(await s.patch({ projectId: null })).toEqual({ status: 200, body: { ok: true, id: "chat-1", title: "Beds", projectId: null, filedAt } });
    expect(s.live).toEqual({ id: "chat-1", title: "Beds", messages: [], createdAt: 1, updatedAt: 2, projectId: undefined, filedAt });
    expect(getSessionProject("chat-1")).toBeUndefined();
    expect(s.saveSession).toHaveBeenCalledWith(s.live);
  });

  it("an id files it under that project", async () => {
    const s = setup("proj-a");
    expect((await s.patch({ projectId: "proj-b" })).status).toBe(200);
    expect(s.live.projectId).toBe("proj-b");
    expect(getSessionProject("chat-1")).toBe("proj-b");
  });

  it("refuses a code folder for an ordinary chat, which neither side would list there", async () => {
    const s = setup("proj-a");
    const reply = await s.patch({ title: "Raised beds", projectId: "proj-code" });
    expect(reply.status).toBe(409);
    expect(reply.body.error).toContain("shop is a code folder");
    expect(s.live).toMatchObject({ title: "Beds", projectId: "proj-a" });
    expect(s.saveSession).not.toHaveBeenCalled();
  });

  it("a rename leaves the project alone", async () => {
    const s = setup("proj-a");
    expect((await s.patch({ title: "Raised beds" })).status).toBe(200);
    expect(s.live.projectId).toBe("proj-a");
    expect(getSessionProject("chat-1")).toBe("proj-a");
  });

  it("answers 404 for an unknown chat, and makes none", async () => {
    const s = setup();
    expect((await s.patch({ projectId: null }, "chat-missing")).status).toBe(404);
    expect(s.getOrCreateSession).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown project", { projectId: "proj-gone" }, 404],
    ["a projectId that is not a string", { projectId: 7 }, 400],
    ["a bad title beside a good projectId", { title: 7, projectId: null }, 400],
    ["neither field", {}, 400],
  ])("refuses %s and changes nothing", async (_label, body, status) => {
    const s = setup("proj-a");
    const reply = await s.patch(body);
    expect(reply.status).toBe(status);
    expect(reply.body.error).toEqual(expect.any(String));
    expect(s.live.projectId).toBe("proj-a");
    expect(s.saveSession).not.toHaveBeenCalled();
  });
});
