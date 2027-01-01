// The order the user gave the sidebar's lists: what the route saves, refuses
// and tells the open windows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { handlePreferencesRoutes } from "../src/routes/settings/preferences.js";
import type { ServerContext } from "../src/server-context.js";

let dataDir = "";
let saved: string | undefined;
const broadcastAll = vi.fn();

beforeEach(() => {
  saved = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "lax-sidebar-order-"));
  process.env.LAX_DATA_DIR = dataDir;
  broadcastAll.mockClear();
});
afterEach(() => {
  if (saved === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = saved;
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method: string, body?: unknown) {
  const res = mockResponse();
  await handlePreferencesRoutes(method, new URL("http://127.0.0.1/api/sidebar/order"), mockJsonRequest(body ?? {}), res.res, { broadcastAll } as unknown as ServerContext, "operator");
  return { status: res.status, body: JSON.parse(res.body) };
}

describe("/api/sidebar/order", () => {
  it("keeps each list's order, and tells every window the whole of it", async () => {
    expect((await call("GET")).body).toEqual({ order: {} });
    await call("POST", { list: "code-folders", ids: ["b", "a"] });
    await call("POST", { list: "in:proj-x1-a2", ids: ["c2", "c1", "c2"] });
    const order = { "code-folders": ["b", "a"], "in:proj-x1-a2": ["c2", "c1"] };
    expect((await call("GET")).body).toEqual({ order });
    expect(broadcastAll).toHaveBeenLastCalledWith({ type: "settings_changed", settings: { sidebarOrder: order } });
  });

  it("gives a list its usual order back when it is saved with no ids, and leaves the others", async () => {
    await call("POST", { list: "chats", ids: ["b", "a"] });
    await call("POST", { list: "projects", ids: ["p"] });
    expect((await call("POST", { list: "chats", ids: [] })).body).toEqual({ order: { projects: ["p"] } });
  });

  it.each([
    ["a list the sidebar has not", { list: "elsewhere", ids: ["a"] }],
    ["a name that is an object's own", { list: "__proto__", ids: ["a"] }],
    ["no list", { ids: ["a"] }],
    ["ids that are not a list", { list: "chats", ids: "a" }],
    ["an id that is not text", { list: "chats", ids: [1] }],
    ["an empty id", { list: "chats", ids: [""] }],
  ])("refuses %s and saves nothing", async (_label, body) => {
    expect((await call("POST", body)).status).toBe(400);
    expect((await call("GET")).body).toEqual({ order: {} });
    expect(broadcastAll).not.toHaveBeenCalled();
  });
});
