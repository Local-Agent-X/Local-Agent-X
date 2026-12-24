// app_delete removes both halves of an app: its registry entry and its folder
// under workspace/apps. The tool once left the folder out, so the app was gone
// from the list while its files stayed and blocked building it again.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

// This file deletes app folders, so it has a workspace of its own, set before
// anything can load the config.
const PREFIX = "lax-app-lifecycle-";
const host = mkdtempSync(join(tmpdir(), PREFIX));
const workspace = join(host, "app", "workspace");
mkdirSync(join(workspace, "apps"), { recursive: true });
process.env.LAX_WORKSPACE = workspace;

const { workspaceRoot } = await import("../../config.js");
const { getLaxDir } = await import("../../lax-data-dir.js");
const { pathIsWithin } = await import("../../security/layer/path-within.js");
const { AppRegistry } = await import("../../app-runtime/index.js");
const { listRestorable } = await import("../../trash-journal.js");
const { appDelete, appList } = await import("./lifecycle.js");
const { APP_TOOL_ACTOR } = await import("./shared.js");

const registry = AppRegistry.getInstance();
const appFolder = (id: string): string => join(workspace, "apps", id);
const FILES = { "index.html": "<title>Notes</title>", "src/main.js": "console.log('notes');" };

/** Throws unless every folder a delete can reach is one this file made. */
function assertThrowawayWorkspace(): void {
  const root = workspaceRoot();
  const temp = resolve(tmpdir());
  const safe = root === resolve(workspace)
    && root.includes(PREFIX)
    && pathIsWithin(temp, root)
    && root !== resolve("workspace")
    && pathIsWithin(temp, resolve(getLaxDir()))
    && !!process.env.LAX_NO_NATIVE_TRASH;
  if (!safe) throw new Error(`refusing to delete apps: the workspace is ${root}, not this test's temp folder`);
}

async function deleteApp(id: string): Promise<{ content: string; isError?: boolean }> {
  assertThrowawayWorkspace();
  return await appDelete.execute({ id }) as { content: string; isError?: boolean };
}

function writeAppFolder(id: string): void {
  for (const [name, text] of Object.entries(FILES)) {
    const file = join(appFolder(id), name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
  }
}

function register(id: string): void {
  const now = Date.now();
  const created = registry.create({
    id, name: id, description: "", components: [], dataBindings: [], actions: [], events: [],
    layout: { type: "stack" }, status: "active", version: 1, createdAt: now, updatedAt: now,
    permissions: { owner: APP_TOOL_ACTOR, visibility: "team", allowedAgents: [], accessLevels: {} },
  }, APP_TOOL_ACTOR);
  expect(created.error).toBeUndefined();
}

function createApp(id: string): void {
  register(id);
  writeAppFolder(id);
}

/** Every file under a folder, by its path in it, with its text. */
function filesUnder(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .map((file) => [relative(dir, file).replace(/\\/g, "/"), readFileSync(file, "utf-8")]));
}

const registeredIds = (): string[] => registry.list().map((a) => a.id);
const everything = () => ({ workspace: filesUnder(host), registry: filesUnder(join(getLaxDir(), "apps")) });

beforeEach(assertThrowawayWorkspace);
afterAll(() => rm(host, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

describe("app_delete", () => {
  it("removes the registry entry and moves the app's folder, files intact, to the app trash", async () => {
    createApp("notes");
    const result = await deleteApp("notes");

    expect(result.isError).toBeFalsy();
    expect(result.content).toBe('App "notes" deleted (registry entry + workspace folder (recycled)).');
    expect(registeredIds()).not.toContain("notes");
    expect(existsSync(appFolder("notes"))).toBe(false);
    expect((await appList.execute({})).content).not.toContain("(notes)");

    const trashed = listRestorable({ kind: "file" }).find((e) => e.original === resolve(appFolder("notes")));
    expect(trashed?.dest).toBeTruthy();
    expect(pathIsWithin(join(getLaxDir(), "trash"), trashed!.dest!)).toBe(true);
    expect(filesUnder(trashed!.dest!)).toMatchObject(FILES);
  });

  it("leaves the app beside it alone", async () => {
    createApp("doomed");
    createApp("neighbor");
    expect((await deleteApp("doomed")).isError).toBeFalsy();

    expect(existsSync(appFolder("doomed"))).toBe(false);
    expect(registeredIds()).toContain("neighbor");
    expect(filesUnder(appFolder("neighbor"))).toEqual(FILES);
  });

  it("deletes an app that is only a folder in the workspace", async () => {
    writeAppFolder("handmade");
    const result = await deleteApp("handmade");
    expect(result.content).toBe('App "handmade" deleted (workspace folder (recycled)).');
    expect(existsSync(appFolder("handmade"))).toBe(false);
  });

  it("removes the entry of an app whose folder is already gone, and claims no folder", async () => {
    register("folderless");
    const result = await deleteApp("folderless");
    expect(result.isError).toBeFalsy();
    expect(result.content).toBe('App "folderless" deleted (registry entry).');
    expect(registeredIds()).not.toContain("folderless");
  });

  it("answers an unknown id with an error and changes nothing", async () => {
    createApp("bystander");
    const before = everything();
    const result = await deleteApp("no-such-app");
    expect(result.isError).toBe(true);
    expect(result.content).toBe("App not found");
    expect(everything()).toEqual(before);
  });

  it("refuses an id that is not one folder name, and touches nothing in or beside apps/", async () => {
    createApp("inside");
    const decoy = join(workspace, "decoy");
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, "keep.txt"), "keep me");
    const before = everything();
    for (const id of ["../decoy", "..\\decoy", decoy, "inside/src", "inside/../../decoy", "..", ".", ""]) {
      const result = await deleteApp(id);
      expect(result.isError, JSON.stringify(id)).toBe(true);
      expect(result.content, JSON.stringify(id)).toMatch(/^Invalid app id/);
      expect(everything(), JSON.stringify(id)).toEqual(before);
    }
  });

  it("frees the id: the same app can be registered and built again", async () => {
    createApp("again");
    await deleteApp("again");
    expect(existsSync(appFolder("again"))).toBe(false);
    createApp("again");
    expect(registeredIds()).toContain("again");
    expect(filesUnder(appFolder("again"))).toEqual(FILES);
  });
});
