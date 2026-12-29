/**
 * The /api/apps routes, driven through handleAppRoutes: rename, the data an app
 * exchanges with its registry record, and the files in its folder.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({
  pins: [] as Array<{ name: string; icon: string; url: string }>,
  failSave: false,
  events: [] as unknown[],
}));
vi.mock("../settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings.js")>()),
  reloadSettings: () => ({ sidebarPins: structuredClone(seam.pins) }),
  saveSettings: (s: { sidebarPins: typeof seam.pins }) => {
    if (seam.failSave) throw new Error("disk full");
    seam.events.push("save");
    seam.pins = s.sidebarPins;
  },
}));
vi.mock("../chat-ws/index.js", () => ({ broadcastAll: (m: unknown) => { seam.events.push(m); } }));
vi.mock("../chat-ws/ide-runtime-error.js", () => ({
  handleAppRuntimeError: async (id: string, body: unknown) => { seam.events.push(["runtime-error", id, body]); },
}));

import { handleAppRoutes } from "./apps.js";
import type { ServerContext } from "../server-context.js";

let workspace: string;
let registry: Record<string, unknown>;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "lax-apps-routes-"));
  mkdirSync(join(workspace, "apps", "notes", "js"), { recursive: true });
  writeFileSync(join(workspace, "apps", "notes", "index.html"), "<h1>notes</h1>");
  writeFileSync(join(workspace, "apps", "notes", "js", "main.js"), "1");
  writeFileSync(join(workspace, "apps", "notes", ".hidden"), "x");
  seam.pins = [{ name: "Notes", icon: "n", url: "/apps/notes/" }, { name: "Other", icon: "o", url: "/apps/other/" }];
  seam.failSave = false;
  seam.events = [];
  registry = { get: () => undefined };
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

async function call(method: string, path: string, body: unknown = {}) {
  const cap = { status: 0, body: "" };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, method }) as unknown as IncomingMessage;
  const res = {
    setHeader: () => {},
    writeHead: (status: number) => { cap.status = status; },
    end: (chunk?: string) => { cap.body += chunk ?? ""; },
  } as unknown as ServerResponse;
  const ctx = {
    appRegistry: registry,
    config: { workspace, port: 7007 },
    broadcastAll: (m: unknown) => { seam.events.push(m); },
  } as unknown as ServerContext;
  const handled = await handleAppRoutes(method, new URL(`http://test${path}`), req, res, ctx, "user");
  return { handled, status: cap.status, text: cap.body, json: () => JSON.parse(cap.body) as unknown };
}

describe("POST /api/apps/<id>/rename", () => {
  it("moves the folder, repoints the pin, then tells open tabs", async () => {
    const r = await call("POST", "/api/apps/notes/rename", { name: " My Notes! " });
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ ok: true, id: "my-notes", name: "My Notes!", renamed: true });
    expect(existsSync(join(workspace, "apps", "notes"))).toBe(false);
    expect(existsSync(join(workspace, "apps", "my-notes", "index.html"))).toBe(true);
    expect(seam.pins.map(p => p.url)).toEqual(["/apps/my-notes/", "/apps/other/"]);
    expect(seam.events).toEqual(["save", { type: "sidebar_pins_changed", pins: seam.pins }]);
  });

  it("still succeeds when the pins cannot be saved", async () => {
    seam.failSave = true;
    expect((await call("POST", "/api/apps/notes/rename", { name: "memo" })).status).toBe(200);
    expect(seam.events).toEqual([]);
  });

  it("refuses a missing name, an empty slug, a missing folder, a taken name and a registered app", async () => {
    mkdirSync(join(workspace, "apps", "taken"));
    expect((await call("POST", "/api/apps/notes/rename", {})).status).toBe(400);
    expect((await call("POST", "/api/apps/notes/rename", { name: "!!!" })).status).toBe(400);
    expect((await call("POST", "/api/apps/ghost/rename", { name: "x" })).status).toBe(404);
    expect((await call("POST", "/api/apps/notes/rename", { name: "taken" })).status).toBe(409);
    expect((await call("POST", "/api/apps/notes/rename", { name: "notes" })).json()).toMatchObject({ renamed: false });
    registry.get = (id: string) => (id === "notes" ? { id } : undefined);
    expect((await call("POST", "/api/apps/notes/rename", { name: "x" })).status).toBe(400);
    expect(existsSync(join(workspace, "apps", "notes"))).toBe(true);
  });
});

describe("an app's live data", () => {
  it("reads state, and 404s without it", async () => {
    registry.getState = (id: string) => (id === "notes" ? { componentValues: { a: 1 } } : null);
    const state = { componentValues: { a: 1 }, valueVersions: { a: expect.stringMatching(/^[\w-]{27}$/) as string } };
    expect((await call("GET", "/api/apps/notes/state")).json()).toEqual(state);
    expect((await call("GET", "/api/dashboards/notes/state")).json()).toEqual(state);
    expect((await call("GET", "/api/apps/ghost/state")).status).toBe(404);
  });

  it("announces a state merge once, not its replay", async () => {
    const update = vi.fn().mockReturnValueOnce({ state: {} }).mockReturnValueOnce({ state: {}, duplicate: true })
      .mockReturnValueOnce({ state: {}, error: "rate" }).mockReturnValueOnce({ error: "gone" });
    registry.updateComponentValues = update;
    const post = () => call("POST", "/api/apps/notes/state", { values: { a: 1 }, actionId: "act-1" });
    expect((await post()).json()).toEqual({ ok: true, duplicate: false });
    expect((await post()).json()).toEqual({ ok: true, duplicate: true });
    expect((await post()).status).toBe(429);
    expect((await post()).status).toBe(404);
    expect(update).toHaveBeenCalledWith("notes", { a: 1 }, "user", "act-1");
    expect(seam.events).toEqual([{ type: "app:state", appId: "notes" }]);
  });

  it("records and broadcasts an event, and lists events since a time", async () => {
    registry.pushEvent = (id: string, e: object) => ({ event: { id, ...e } });
    registry.getEvents = (id: string, since?: number) => [id, since ?? null];
    const r = await call("POST", "/api/apps/notes/events", { data: 2 });
    expect(r.json()).toMatchObject({ appId: "notes", type: "unknown", data: 2 });
    expect(seam.events).toEqual([expect.objectContaining({ type: "app:event", appId: "notes" })]);
    expect((await call("GET", "/api/apps/notes/events?since=5")).json()).toEqual(["notes", 5]);
    expect((await call("GET", "/api/apps/notes/events")).json()).toEqual(["notes", null]);
    registry.pushEvent = () => ({ error: "rate" });
    expect((await call("POST", "/api/apps/notes/events", {})).status).toBe(429);
  });

  it("passes on runtime errors, audit reads and consumed actions", async () => {
    const consume = vi.fn();
    registry.consumeActions = consume;
    registry.getAuditLog = (id: string, limit: number) => [id, limit];
    expect((await call("POST", "/api/apps/notes/runtime-error", { message: "boom" })).status).toBe(200);
    expect(seam.events).toEqual([["runtime-error", "notes", { message: "boom" }]]);
    expect((await call("GET", "/api/apps/notes/audit?limit=900")).json()).toEqual(["notes", 200]);
    expect((await call("GET", "/api/apps/notes/audit")).json()).toEqual(["notes", 50]);
    expect((await call("POST", "/api/apps/notes/actions/consume", {})).status).toBe(400);
    expect((await call("POST", "/api/apps/notes/actions/consume", { actionIds: ["a"] })).status).toBe(200);
    expect(consume.mock.calls).toEqual([["notes", ["a"]]]);
  });
});

describe("the files in an app's folder", () => {
  it("lists them without dotfiles", async () => {
    expect(((await call("GET", "/api/apps/notes/files")).json() as string[]).sort()).toEqual(["index.html", "js/main.js"]);
    expect((await call("GET", "/api/apps/ghost/files")).status).toBe(404);
  });

  it("reads one, and refuses a path that leaves the folder", async () => {
    expect((await call("GET", "/api/apps/notes/files/index.html")).text).toBe("<h1>notes</h1>");
    expect((await call("GET", "/api/apps/notes/files/nope.txt")).status).toBe(404);
    expect((await call("GET", "/api/apps/notes/files/..%2F..%2Fsecret.txt")).status).toBe(403);
  });
});

it("leaves a path no app route owns to other handlers", async () => {
  expect((await call("GET", "/api/apps/notes/no-such-thing")).handled).toBe(false);
});
