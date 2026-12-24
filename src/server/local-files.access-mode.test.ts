// What a paired device may open follows the File Access setting. Nothing of the
// file gate is replaced here: the setting is saved the way Settings saves it, read
// back from security.json, and judged by the real rule. local-files.test.ts
// replaces that rule for its whole file, so these cases cannot live there.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LAXConfig } from "../types.js";
import { getRuntimeConfig, setRuntimeConfig, workspaceRoot } from "../config.js";
import { loadFileAccessMode, SecurityLayer, type FileAccessMode } from "../security/layer/index.js";
import { localFileRefusal, localFilesAddress, serveLocalFile } from "./local-files.js";

const WORKSPACE_ONLY = "Blocked: workspace mode — reads restricted to the workspace folder only. Change to 'common' mode in Settings to access Downloads, Documents, etc.";
const COMMON_ONLY = "Blocked: cannot read files outside project and user directories. Change to 'unrestricted' mode in Settings for full access.";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-local-files-mode-")));
const home = join(base, "home");
const dataDir = join(home, ".lax");
const settingsFile = join(dataDir, "security.json");
// Common mode also allows the workspace's parent, so the workspace sits one
// level down and `outside` is beyond both.
const workspace = join(base, "project", "workspace");
const outside = join(base, "outside");

function picture(folder: string, name: string): string {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, `bytes of ${path}`);
  return path;
}

const inWorkspace = picture(workspace, "inside.png");
const besideWorkspace = picture(join(base, "project"), "beside.png");
const inDownloads = picture(join(home, "Downloads"), "download.png");
const outsidePicture = picture(outside, "photo.png");
const outsideCredentials = picture(outside, ".env.png");

let savedConfig: LAXConfig;
beforeAll(() => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("LAX_DATA_DIR", dataDir);
  mkdirSync(dataDir, { recursive: true });
  savedConfig = getRuntimeConfig();
  setRuntimeConfig({ ...savedConfig, workspace });
});
beforeEach(() => rmSync(settingsFile, { force: true }));
afterAll(() => {
  vi.unstubAllEnvs();
  setRuntimeConfig(savedConfig);
  rmSync(base, { recursive: true, force: true });
});

/** Saves the setting as the Settings page does, and checks it reached the file. */
function setFileAccess(mode: FileAccessMode): void {
  new SecurityLayer(workspace).setFileAccessMode(mode);
  expect(existsSync(settingsFile)).toBe(true);
  expect(loadFileAccessMode()).toBe(mode);
}

/** What the device receives for a file. */
function fetched(absPath: string): { status: number; body: string } {
  const out = { status: 0, body: "" };
  const res = {
    writeHead: (status: number) => { out.status = status; return res; },
    setHeader: () => undefined,
    end: (body?: string | Buffer) => { out.body = body?.toString() ?? ""; },
  } as unknown as ServerResponse;
  serveLocalFile(new URL("http://127.0.0.1" + localFilesAddress(absPath)), { headers: {} } as IncomingMessage, res);
  return out;
}

function expectServed(path: string, content = path): void {
  expect(localFileRefusal(path)).toBeNull();
  expect(fetched(path)).toEqual({ status: 200, body: `bytes of ${content}` });
}

function expectRefused(path: string, reason: string): void {
  expect(localFileRefusal(path)).toBe(reason);
  const answer = fetched(path);
  expect(answer.status).toBe(403);
  expect(JSON.parse(answer.body)).toEqual({ error: `Not served: ${reason}` });
}

/** Paths inside the workspace that lead to the outside picture: through a linked
 *  folder (a junction on Windows, which needs no privilege), and through a linked
 *  file wherever the account may create one. */
function linksToOutsidePicture(): string[] {
  const folder = join(workspace, "linked-folder");
  symlinkSync(outside, folder, "junction");
  const paths = [join(folder, "photo.png")];
  const file = join(workspace, "linked.png");
  try {
    symlinkSync(outsidePicture, file, "file");
    paths.push(file);
  } catch (e) {
    // Windows refuses a file link to an account without the privilege.
    if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
  }
  return paths;
}

describe("local files a device may open, by File Access setting", () => {
  it("reads the workspace this file made", () => {
    expect(workspaceRoot()).toBe(workspace);
  });

  it("workspace: serves a picture in the workspace and none outside it", () => {
    setFileAccess("workspace");
    expectServed(inWorkspace);
    for (const path of [outsidePicture, besideWorkspace, inDownloads]) expectRefused(path, WORKSPACE_ONLY);
  });

  it("common: adds the project folder and the user's own folders, nothing further", () => {
    setFileAccess("common");
    for (const path of [inWorkspace, besideWorkspace, inDownloads]) expectServed(path);
    expectRefused(outsidePicture, COMMON_ONLY);
  });

  it("unrestricted: serves a picture inside the workspace or outside it", () => {
    setFileAccess("unrestricted");
    for (const path of [inWorkspace, outsidePicture]) expectServed(path);
  });

  it("follows a change of the setting on the next request", () => {
    setFileAccess("unrestricted");
    expectServed(outsidePicture);
    setFileAccess("workspace");
    expectRefused(outsidePicture, WORKSPACE_ONLY);
  });

  it("no setting saved: the fresh-install default, unrestricted, applies", () => {
    expect(existsSync(settingsFile)).toBe(false);
    expect(loadFileAccessMode()).toBe("unrestricted");
    expectServed(outsidePicture);
  });

  it("workspace: a link in the workspace to a picture outside it is judged by where it leads", () => {
    const links = linksToOutsidePicture();
    // Served when unrestricted, so the refusal below is the setting's, not a broken link's.
    setFileAccess("unrestricted");
    for (const link of links) expectServed(link, outsidePicture);
    setFileAccess("workspace");
    for (const link of links) expectRefused(link, WORKSPACE_ONLY);
  });

  it("unrestricted: still refuses a credential file named as a picture", () => {
    setFileAccess("unrestricted");
    expectRefused(outsideCredentials, "a credential file");
  });
});
