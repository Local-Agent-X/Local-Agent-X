/**
 * POST /api/artifacts/reveal shows a listed file in its folder, through the
 * desktop app. The owner had no way from the Artifacts panel, or from a picture
 * in the chat, to find where a file was (2026-12-25).
 *
 * The desktop app is handed a path only for a file this server listed: an
 * address it serves, or a row of the named chat's artifact list. A path sent
 * as the request's ref is not one.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";

const dirs = vi.hoisted(() => ({ workspace: "", uploads: "" }));
const bridge = vi.hoisted(() => ({ available: true, shown: [] as string[], shows: true }));

vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  workspaceRoot: () => dirs.workspace,
  uploadsDir: () => dirs.uploads,
}));
vi.mock("../session/project-folder.js", () => ({
  sessionFolderFor: (s: { folder?: string }) => (s.folder ? join(dirs.workspace, s.folder) : undefined),
}));
vi.mock("../desktop-bridge.js", () => ({
  desktopBridgeAvailable: () => bridge.available,
  desktopRevealFile: async (path: string) => { bridge.shown.push(path); return bridge.shows; },
}));

import { handleArtifactRoutes } from "./artifacts.js";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-artifacts-reveal-")));
dirs.workspace = join(base, "workspace");
dirs.uploads = join(base, "data", "uploads");
for (const dir of [join(dirs.workspace, "images", "cards"), join(dirs.workspace, "photo-private"), join(dirs.workspace, "apps", "habit", "spec"), dirs.uploads]) {
  mkdirSync(dir, { recursive: true });
}
const served = join(dirs.workspace, "images", "f176f896-couple.jpg");
const original = join(dirs.workspace, "photo-private", "couple.jpg");
const plan = join(dirs.workspace, "apps", "habit", "spec", "plan.md");
const upload = join(dirs.uploads, "abc123.png");
const outside = join(base, "notes.txt");
// A card's picture (show_card saves it under images/cards; no chat lists it as an artifact).
const card = join(dirs.workspace, "images", "cards", "0a1b2c3d4e5f.jpg");
const unlisted = join(base, "unlisted.txt");
for (const file of [served, original, plan, upload, outside, unlisted, card]) writeFileSync(file, "x");
afterAll(() => { rmSync(base, { recursive: true, force: true }); });

const call = (name: string, args: Record<string, unknown>) => ({ function: { name, arguments: JSON.stringify(args) } });
const sessions = [
  { id: "reveal-a", title: "A", updatedAt: 2, messages: [
    { role: "assistant", content: "See https://example.com/page", tool_calls: [
      call("read", { path: "photo-private/couple.jpg" }),
      call("read", { path: outside }),
      call("read", { path: join(base, "gone.txt") }),
    ] },
    { role: "tool", content: "View: /images/f176f896-couple.jpg and /images/gone.png" },
    { role: "user", content: [{ type: "image_url", image_url: { url: "/uploads/abc123.png" } }] },
  ] },
  { id: "reveal-b", title: "B", updatedAt: 1, folder: "apps/habit", messages: [
    { role: "assistant", content: "", tool_calls: [call("write", { path: "spec/plan.md", content: "x" })] },
  ] },
];
const ctx = {
  config: { authToken: "tok-0123456789" },
  sessionStore: { list: () => sessions, load: (id: string) => sessions.find((s) => s.id === id) },
} as unknown as ServerContext;

async function ask(method: string, path: string, body?: unknown, role = "operator"): Promise<{ status: number; data: Record<string, unknown> }> {
  const out = { status: 0, text: "" };
  const res = { writeHead(status: number) { out.status = status; return res; }, setHeader() {}, end(b: string) { out.text = b; } } as unknown as ServerResponse;
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {} }) as unknown as IncomingMessage;
  const handled = await handleArtifactRoutes(method, new URL(path, "http://127.0.0.1"), req, res, ctx, role as never);
  expect(handled).toBe(true);
  return { status: out.status, data: JSON.parse(out.text) as Record<string, unknown> };
}
const reveal = (body: unknown, role?: string) => ask("POST", "/api/artifacts/reveal", body, role);

beforeEach(() => { bridge.available = true; bridge.shows = true; bridge.shown = []; });

describe("GET /api/artifacts marks the rows whose file is on disk", () => {
  it("marks a workspace file, its served copy, an upload and a file outside the workspace; never a link or a file that is gone", async () => {
    const { data } = await ask("GET", "/api/artifacts");
    const onDisk = Object.fromEntries((data.artifacts as Array<{ ref: string; onDisk?: boolean }>).map((a) => [a.ref, a.onDisk === true]));
    expect(onDisk).toEqual({
      "photo-private/couple.jpg": true,
      [outside]: true,
      [join(base, "gone.txt")]: false,
      "/images/f176f896-couple.jpg": true,
      "/images/gone.png": false,
      "/uploads/abc123.png": true,
      "https://example.com/page": false,
      "spec/plan.md": true,
    });
  });
});

describe("GET /api/artifacts/reveal", () => {
  it("says whether this server has a desktop app to show a file with", async () => {
    expect((await ask("GET", "/api/artifacts/reveal")).data).toEqual({ available: true });
    bridge.available = false;
    expect((await ask("GET", "/api/artifacts/reveal")).data).toEqual({ available: false });
  });
});

describe("POST /api/artifacts/reveal", () => {
  it("shows a chat picture by the address it was served from, wherever that file lives", async () => {
    expect((await reveal({ ref: "/images/f176f896-couple.jpg" })).status).toBe(200);
    expect((await reveal({ ref: "/uploads/abc123.png" })).status).toBe(200);
    expect((await reveal({ ref: "/files/photo-private/couple.jpg" })).status).toBe(200);
    expect((await reveal({ ref: "/images/cards/0a1b2c3d4e5f.jpg" })).status).toBe(200);
    expect(bridge.shown).toEqual([served, upload, original, card]);
  });

  it("shows an artifact row's file, resolved as the tool resolved it", async () => {
    expect((await reveal({ ref: "photo-private/couple.jpg", session: "reveal-a" })).status).toBe(200);
    expect((await reveal({ ref: "spec/plan.md", session: "reveal-b" })).status).toBe(200);
    expect((await reveal({ ref: outside, session: "reveal-a" })).status).toBe(200);
    expect(bridge.shown).toEqual([original, plan, outside]);
  });

  it("shows nothing for a path the app did not list", async () => {
    for (const body of [
      { ref: unlisted },
      { ref: unlisted, session: "reveal-a" },
      { ref: outside },
      { ref: outside, session: "reveal-b" },
      { ref: outside, session: "no-such-chat" },
      { ref: "/images/../../notes.txt" },
      { ref: "/files/..%2Fnotes.txt" },
      { ref: "https://example.com/page", session: "reveal-a" },
      { ref: "" },
      {},
    ]) {
      expect((await reveal(body)).status).toBe(404);
    }
    expect(bridge.shown).toEqual([]);
  });

  it("answers that the file is gone rather than asking the desktop for it", async () => {
    const { status, data } = await reveal({ ref: "/images/gone.png" });
    expect(status).toBe(404);
    expect(data.error).toMatch(/no longer on this computer/);
    expect(bridge.shown).toEqual([]);
  });

  it("says so when there is no desktop app, or the desktop app could not show the file", async () => {
    bridge.available = false;
    expect((await reveal({ ref: "/images/f176f896-couple.jpg" })).status).toBe(409);
    expect(bridge.shown).toEqual([]);
    bridge.available = true;
    bridge.shows = false;
    expect((await reveal({ ref: "/images/f176f896-couple.jpg" })).status).toBe(502);
  });

  it("is the operator's alone", async () => {
    for (const role of ["user", "readonly", "agent"]) {
      expect((await reveal({ ref: "/images/f176f896-couple.jpg" }, role)).status).toBe(403);
      expect((await ask("GET", "/api/artifacts/reveal", undefined, role)).status).toBe(403);
    }
    expect(bridge.shown).toEqual([]);
  });
});

// "lets also add a copy file location" (the owner, 2026-12-25): the full path
// of a listed file, for the page to put on the clipboard. It needs no desktop
// app, and answers for the same files a reveal does and no other.
describe("POST /api/artifacts/path", () => {
  const where = (body: unknown, role?: string) => ask("POST", "/api/artifacts/path", body, role);

  it("answers the full path of a chat picture and of an artifact row's file", async () => {
    expect((await where({ ref: "/images/f176f896-couple.jpg" })).data).toEqual({ path: served });
    expect((await where({ ref: "/uploads/abc123.png" })).data).toEqual({ path: upload });
    expect((await where({ ref: "/files/photo-private/couple.jpg" })).data).toEqual({ path: original });
    expect((await where({ ref: "/images/cards/0a1b2c3d4e5f.jpg" })).data).toEqual({ path: card });
    expect((await where({ ref: "photo-private/couple.jpg", session: "reveal-a" })).data).toEqual({ path: original });
    expect((await where({ ref: "spec/plan.md", session: "reveal-b" })).data).toEqual({ path: plan });
    expect((await where({ ref: outside, session: "reveal-a" })).data).toEqual({ path: outside });
  });

  it("answers without a desktop app, and asks none", async () => {
    bridge.available = false;
    expect((await where({ ref: "/images/f176f896-couple.jpg" })).status).toBe(200);
    expect(bridge.shown).toEqual([]);
  });

  it("answers nothing about a path the app did not list, or a file that is gone", async () => {
    for (const body of [
      { ref: unlisted },
      { ref: unlisted, session: "reveal-a" },
      { ref: outside },
      { ref: outside, session: "reveal-b" },
      { ref: "/images/../../notes.txt" },
      { ref: "/files/..%2Fnotes.txt" },
      { ref: "https://example.com/page", session: "reveal-a" },
      { ref: "/images/gone.png" },
      {},
    ]) {
      const { status, data } = await where(body);
      expect(status).toBe(404);
      expect(data).toEqual({ error: "That file is no longer on this computer." });
    }
  });

  it("is the operator's alone", async () => {
    for (const role of ["user", "readonly", "agent"]) {
      const { status, data } = await where({ ref: "/images/f176f896-couple.jpg" }, role);
      expect(status).toBe(403);
      expect(data.path).toBeUndefined();
    }
  });
});
