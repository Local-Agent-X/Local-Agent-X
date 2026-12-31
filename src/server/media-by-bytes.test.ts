// No route hands a player a playlist: whatever plays one goes to the addresses it
// names. Told by the bytes, under any name, on every route that serves a file.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { MP4_START, PLAYLIST } from "../tools/shared/media-samples.test-helper.js";
import type { LAXConfig } from "../types.js";
import { signAgentFilePath } from "./agent-file-links.js";
import { localFilesAddress } from "./local-files.js";
import { serveAgentFile, serveProtectedAssets } from "./static-assets.js";
import { serveWorkspaceApp } from "./workspace-app-serving.js";

vi.mock("../security/layer/index.js", async (original) => ({ ...(await original<object>()), evaluateFileAccess: () => ({ allowed: true }) }));

const root = mkdtempSync(join(tmpdir(), "lax-media-bytes-")), workspace = join(root, "workspace"), outside = join(root, "Clips");
const config = { authToken: "operator-token-for-test-0123456789", workspace, port: 7007 } as LAXConfig;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FOLDERS: Record<string, string> = {
  "/videos/": join(workspace, "videos"), "/images/": join(workspace, "images"), "/uploads/": join(root, "uploads"),
  "/files/clips/": join(workspace, "clips"), "/files/videos/": join(workspace, "videos"),
  "/brands/acme/": join(root, "brands", "acme"), "/skins/night/": join(root, "skins", "night"),
  "/local-files/": outside, "/apps/shop/": join(workspace, "apps", "shop"),
};
const ROUTES = Object.keys(FOLDERS);

function get(route: string, name: string, bytes: Buffer | string, range?: string): { status: number; body: string } {
  mkdirSync(FOLDERS[route], { recursive: true });
  writeFileSync(join(FOLDERS[route], name), bytes);
  const out = { status: 0, body: "" };
  const res = { writeHead(status: number) { out.status = status; return res; }, setHeader() {}, end(body?: unknown) { out.body = body === undefined ? "" : String(body); } } as unknown as ServerResponse;
  const req = { headers: { authorization: `Bearer ${config.authToken}`, ...(range ? { range } : {}) } } as unknown as IncomingMessage;
  const path = route === "/local-files/" ? localFilesAddress(join(outside, name)) : route + name;
  const url = new URL(path, "http://127.0.0.1:7007");
  if (route.startsWith("/files/")) {
    url.searchParams.set("sig", signAgentFilePath(config.authToken, path.slice("/files/".length)));
    serveAgentFile("GET", url, req, res, config);
  } else if (route === "/apps/shop/") {
    serveWorkspaceApp("GET", url, req, res, config, root, { readDevServerRecord: () => null, ensureFrameworkRegistered: () => {}, ensureDevServerRunning: () => { throw new Error("none"); }, proxyFrontendDevServer: () => { throw new Error("none"); } });
  } else serveProtectedAssets("GET", url, req, res, config, root);
  return out;
}

const refused = { status: 415, body: expect.not.stringContaining("media.example") };
const DASH = `<?xml version="1.0"?>\n<!-- made here -->\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><BaseURL>http://media.example/</BaseURL></MPD>`;

describe.each(ROUTES)("%s", (route) => {
  it("plays a video, whole and in pieces", () => {
    expect(get(route, "tour.mp4", MP4_START).status).toBe(200);
    expect(get(route, "tour.mp4", MP4_START, "bytes=0-3").status).toBe(route === "/apps/shop/" ? 200 : 206);
  });
  it("refuses a playlist under a video's or a sound's name, whole or a piece past its first line", () => {
    for (const bytes of [PLAYLIST, DASH, `\ufeff\r\n${PLAYLIST}`]) {
      expect(get(route, "tour.mp4", bytes)).toEqual(refused);
      expect(get(route, "tour.mp4", bytes, "bytes=8-")).toEqual(refused);
      expect(get(route, "tour.mp3", bytes)).toEqual(refused);
    }
  });
  it("refuses under a video's name what is no video", () => {
    expect(get(route, "tour.webm", "not a video").status).toBe(415);
  });
});

describe("a playlist under any other name", () => {
  // /local-files/ serves only documents, pictures and media, by name.
  const NAMES = ["list.txt", "list.m3u8", "list.ogv", "list.3gp", "list.ts", "list.mp4.x", "list", "list.json"];
  it.each(ROUTES.filter((route) => !["/apps/shop/", "/local-files/"].includes(route)))("is refused on %s", (route) => {
    for (const name of NAMES) for (const range of [undefined, "bytes=0-"]) expect(get(route, name, PLAYLIST, range), name).toEqual(refused);
  });
  it("is refused on /local-files/", () => {
    for (const name of ["list.txt", "list.json", "list.wav", "list.csv"]) expect(get("/local-files/", name, PLAYLIST), name).toEqual(refused);
  });
  it("is an app's own to ship under its own name, never under a clip's or a picture's", () => {
    for (const name of ["stream.m3u8", "stream.mpd", "playlist.xml", "playlist.txt"]) expect(get("/apps/shop/", name, name.endsWith("mpd") ? DASH : PLAYLIST).status, name).toBe(200);
    for (const name of ["a.ogv", "a.3gp", "a.png", "a.wav"]) expect(get("/apps/shop/", name, PLAYLIST).status, name).toBe(415);
  });
});

describe("what is no playlist", () => {
  it.each(ROUTES.filter((route) => route !== "/local-files/"))("is served as before on %s", (route) => {
    for (const [name, text] of [["a.txt", "Notes on #EXTM3U files"], ["a.json", "{}"], ["a.md", ""], ["a.svg", `<?xml version="1.0"?><svg/>`]]) expect(get(route, name, text), name).toEqual({ status: 200, body: text });
  });
});
