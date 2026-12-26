// The app's own data folder is never handed to a paired phone (owner's call,
// 2026-12-26): config.json in it holds the operator token. /local-files reads by
// full path, so it is asked by every name the folder answers to; the routes that
// serve one folder are asked with that folder set to, around, or linked into it.
// The real file gate and the real settings file decide here; nothing is mocked.
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { IncomingMessage } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockResponse } from "./helpers/http-mocks.js";
import type { LAXConfig } from "../src/types.js";

const WINDOWS = process.platform === "win32";
const MODES = ["workspace", "common", "unrestricted"] as const;
const TOKEN = "operator-token";
const req = { headers: { authorization: `Bearer ${TOKEN}` } } as IncomingMessage;

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-app-data-served-")));
const home = join(base, "home");
const dataDir = join(home, "agent data folder");
vi.stubEnv("HOME", home);
vi.stubEnv("USERPROFILE", home);
vi.stubEnv("LAX_DATA_DIR", dataDir);
// Read once, when its module loads, so everything of the app is imported after this.
vi.stubEnv("LAX_WORKTREE_BASE", join(dataDir, "worktrees"));

const { getRuntimeConfig, setRuntimeConfig } = await import("../src/config.js");
const { SecurityLayer } = await import("../src/security/layer/index.js");
const { handleAppFileListRoute, handleAppFileReadRoute } = await import("../src/routes/apps-files.js");
const { browseWorkspaceFolder } = await import("../src/routes/workspace-files.js");
const { signAgentFilePath } = await import("../src/server/agent-file-links.js");
const { resolveAppStaticFile } = await import("../src/server/app-serving-policy.js");
const { serveAgentFile, serveProtectedAssets } = await import("../src/server/static-assets.js");

const saved: LAXConfig = getRuntimeConfig();
let config: LAXConfig;

function file(...at: string[]): string {
  const path = join(...at);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `bytes of ${at[at.length - 1]}`);
  return path;
}
function useWorkspace(workspace: string): string {
  mkdirSync(workspace, { recursive: true });
  config = { ...saved, workspace, authToken: TOKEN };
  setRuntimeConfig(config);
  return workspace;
}
function linkTo(target: string, at: string): string {
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at, WINDOWS ? "junction" : "dir");
  return at;
}
/** The 8.3 name Windows gave `p`, or "" where the volume keeps none. */
function shortName(p: string): string {
  if (!WINDOWS) return "";
  const out = execSync(`cmd /c for %I in ("${p}") do @echo %~sI`, { encoding: "utf8" }).trim();
  return out.toLowerCase() === p.toLowerCase() ? "" : out;
}

/** What GET <pathname> answers, as the phone gets it. */
function get(pathname: string): { status: number | null; body: string } {
  const out = mockResponse();
  expect(serveProtectedAssets("GET", new URL(`http://127.0.0.1${pathname}`), req, out.res, config, dataDir)).toBe(true);
  return { status: out.status, body: out.body };
}
const local = (path: string) => get(`/local-files/${encodeURIComponent(path)}`);
const workspaceFile = (rel: string): number | null => {
  const out = mockResponse();
  const url = new URL(`http://127.0.0.1/files/${encodeURIComponent(rel)}?sig=${signAgentFilePath(TOKEN, rel)}`);
  serveAgentFile("GET", url, req, out.res, config);
  return out.status;
};
const appFile = (id: string, rel: string): number | null => {
  const out = mockResponse();
  handleAppFileReadRoute("GET", `/api/apps/${id}/files/${encodeURIComponent(rel)}`, req, out.res, (status) => { out.status = status; }, config.workspace);
  return out.status;
};
const appListing = (id: string): unknown => {
  let answer: unknown;
  handleAppFileListRoute("GET", `/api/apps/${id}/files`, (_status, data) => { answer = data; }, config.workspace);
  return answer;
};

/** The app's own: the token, the other tokens, an agent's notes, a saved chat, a mission's raw report. */
const PRIVATE = ["config.json", "tokens.json", "agent-inbox.json", join("sessions", "chat.json"), join("cron", "reports", "job", "r.md")];

beforeAll(() => {
  for (const rel of PRIVATE) file(dataDir, rel);
  file(dataDir, "uploads", "photo.png");
  file(dataDir, "worktrees", "chat-1", "docs", "plan.md");
});
beforeEach(() => { useWorkspace(join(base, "project", "workspace")); });
afterAll(() => {
  vi.unstubAllEnvs();
  setRuntimeConfig(saved);
  rmSync(base, { recursive: true, force: true });
});

const MISSING = { status: 404, body: JSON.stringify({ error: "Not served: no such file" }) };

describe.each(MODES)("/local-files with File Access %s", (mode) => {
  beforeEach(() => { new SecurityLayer(config.workspace).setFileAccessMode(mode); });

  it("answers a file of the app's own data as it answers a missing one", () => {
    expect(local(join(dataDir, "gone.json"))).toEqual(MISSING);
    expect(local(join(dataDir, "sessions", "gone.json"))).toEqual(MISSING);
    for (const rel of PRIVATE) expect(local(join(dataDir, rel)), rel).toEqual(MISSING);
    const folder = join(dataDir, "folder.json");
    mkdirSync(folder, { recursive: true });
    expect(local(folder)).toEqual(MISSING);
  });

  it("whatever name the folder is reached by", () => {
    const names = [
      linkTo(dataDir, join(config.workspace, `link-${mode}`)),
      `${dataDir}/`,
      join(dataDir, "uploads", ".."),
      ...(WINDOWS ? [dataDir.toUpperCase(), dataDir.replace(/\\/g, "/"), `${dataDir}.`] : []),
      shortName(dataDir),
    ].filter(Boolean);
    for (const name of names) for (const leaf of ["config.json", "tokens.json", "agent-inbox.json"]) {
      expect(local(`${name}/${leaf}`), `${name}/${leaf}`).toEqual(MISSING);
    }
    const everyByte = [...Buffer.from(join(dataDir, "config.json"))].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
    expect(get(`/local-files/${everyByte}`)).toEqual(MISSING);
  });

  it("still serves what a reply names there: an upload, a session's copy of a project, a workspace kept inside", () => {
    expect(local(join(dataDir, "uploads", "photo.png"))).toEqual({ status: 200, body: "bytes of photo.png" });
    expect(local(join(dataDir, "worktrees", "chat-1", "docs", "plan.md"))).toEqual({ status: 200, body: "bytes of plan.md" });
    const inside = file(useWorkspace(join(dataDir, "workspace")), "report.pdf");
    expect(local(inside)).toEqual({ status: 200, body: "bytes of report.pdf" });
    expect(local(join(dataDir, "config.json"))).toEqual(MISSING);
  });

  it("serves none of it because the workspace is the data folder, or holds it", () => {
    for (const workspace of [dataDir, dirname(dataDir)]) {
      useWorkspace(workspace);
      for (const rel of PRIVATE) expect(local(join(dataDir, rel)), workspace).toEqual(MISSING);
    }
  });

  it("does not follow a link out of a served folder into the rest", () => {
    const link = linkTo(join(dataDir, "sessions"), join(dataDir, "uploads", `chats-${mode}`));
    expect(local(join(link, "chat.json"))).toEqual(MISSING);
  });
});

describe("a file the File Access setting refuses", () => {
  it("is refused the same way whether or not it exists", () => {
    new SecurityLayer(config.workspace).setFileAccessMode("workspace");
    const there = local(file(base, "outside", "photo.png"));
    expect(there.status).toBe(403);
    expect(local(join(base, "outside", "gone.png"))).toEqual(there);
  });
});

describe("the routes that serve one folder", () => {
  it("serve nothing of the app's data out of a workspace that is, or holds, its folder", () => {
    for (const workspace of [dataDir, dirname(dataDir)]) {
      useWorkspace(workspace);
      for (const rel of PRIVATE) expect(workspaceFile(join(relative(workspace, dataDir), rel).replace(/\\/g, "/")), rel).toBe(403);
      expect(browseWorkspaceFolder(workspace, relative(workspace, dataDir).replace(/\\/g, "/"))).toBeNull();
    }
    expect(workspaceFile("notes.txt")).toBe(404);
  });

  it("serve nothing of it out of an app or media folder that is a link to it", () => {
    for (const workspace of [join(base, "project", "workspace"), join(dataDir, "workspace")]) {
      useWorkspace(workspace);
      linkTo(dataDir, join(workspace, "apps", "whole"));
      linkTo(join(dataDir, "sessions"), join(workspace, "apps", "chats"));
      linkTo(dataDir, join(workspace, "images"));
      for (const [id, rel] of [["whole", "config.json"], ["whole", "tokens.json"], ["chats", "chat.json"]]) {
        expect(appFile(id, rel), `${id}/${rel}`).toBe(403);
        expect(resolveAppStaticFile(join(workspace, "apps", id), `/${rel}`, false)).toEqual({ kind: "forbidden" });
        expect(workspaceFile(`apps/${id}/${rel}`)).toBe(403);
        expect(appListing(id)).toEqual({ error: "App directory not found" });
      }
      expect(get("/images/config.json").status).toBe(403);
    }
  });

  it("still serve uploads, and a workspace kept in the data folder or linked to there", () => {
    expect(get("/uploads/photo.png")).toEqual({ status: 200, body: "bytes of photo.png" });
    const inside = useWorkspace(join(dataDir, "own workspace"));
    file(inside, "apps", "shop", "a.json");
    file(inside, "images", "cat.png");
    for (const workspace of [inside, linkTo(inside, join(base, "linked workspace"))]) {
      useWorkspace(workspace);
      expect(workspaceFile("images/cat.png")).toBe(200);
      expect(get("/images/cat.png").status).toBe(200);
      expect(appFile("shop", "a.json")).toBe(200);
      expect(appListing("shop")).toEqual(["a.json"]);
    }
  });

  it("refuse a credential file by its short name", () => {
    const short = shortName(file(config.workspace, "credentials.json"));
    if (!short) return; // this volume keeps no short names
    expect(workspaceFile(short.split("\\").pop()!)).toBe(403);
  });
});
