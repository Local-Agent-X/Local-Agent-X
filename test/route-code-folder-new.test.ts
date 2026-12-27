/**
 * POST /api/code-folders/new: a paired phone making a folder to code in. One
 * folder is made inside the workspace and added as a code folder; whatever is
 * refused leaves the disk and the project list as they were.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerContext } from "../src/server-context.js";
import { ProjectStore } from "../src/agent-store/index.js";
import { getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const broadcastAll = vi.hoisted(() => vi.fn());
vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll }));
const { handleProjectRoutes } = await import("../src/routes/agents/projects.js");
const { typedFolderNameProblem } = await import("../src/routes/agents/new-code-folder.js");

const originalConfig = getRuntimeConfig();
const store = ProjectStore.getInstance();
let root: string;
let ws: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-new-code-folder-"));
  ws = join(root, "workspace");
  mkdirSync(join(ws, "clients", "acme"), { recursive: true });
  mkdirSync(join(ws, "clients", ".private"));
  mkdirSync(join(ws, "clients", "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "notes.txt"), "mine");
  mkdirSync(join(root, "outside"));
  setRuntimeConfig({ ...originalConfig, workspace: ws });
  broadcastAll.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const p of store.list().filter((x) => x.workspace?.startsWith(root))) store.delete(p.id);
  setRuntimeConfig(originalConfig);
  rmSync(root, { recursive: true, force: true });
});

async function call(method: "GET" | "POST", path: string, body: unknown = {}) {
  const cap = mockResponse();
  await handleProjectRoutes(method, new URL(`http://test${path}`), mockJsonRequest(body), cap.res, { projectStore: store } as unknown as ServerContext, "user");
  return { status: cap.status, body: JSON.parse(cap.body) };
}
const create = (body: unknown) => call("POST", "/api/code-folders/new", body);
const everything = () => (readdirSync(root, { recursive: true }) as string[]).sort();

/** The request is refused with this status and code, and changes nothing. */
async function expectRefused(body: unknown, status: number, code: string) {
  const label = JSON.stringify(body);
  const before = everything();
  const projects = store.list().length;
  const r = await create(body);
  expect({ status: r.status, body: r.body }, label).toEqual({ status, body: { error: expect.stringMatching(/\w.*\.|:/), code } });
  expect(everything(), label).toEqual(before);
  expect(store.list(), label).toHaveLength(projects);
  expect(broadcastAll, label).not.toHaveBeenCalled();
  return r.body.error as string;
}

describe("POST /api/code-folders/new", () => {
  it("makes the folder, adds it, answers its view and tells open tabs once", async () => {
    const r = await create({ parent: "", name: "garden" });
    expect(r).toEqual({ status: 200, body: { id: expect.stringMatching(/^proj-/), name: "garden", workspace: join(ws, "garden") } });
    expect(statSync(join(ws, "garden")).isDirectory()).toBe(true);
    expect(broadcastAll.mock.calls).toEqual([[{ type: "projects_changed" }]]);
    expect((await call("GET", "/api/code-folders")).body).toContainEqual(r.body);
  });

  it("makes it in a nested folder, keeps the spaces in a name and trims its ends", async () => {
    const r = await create({ parent: "clients/acme", name: " \t My new shop \t" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: "My new shop", workspace: join(ws, "clients", "acme", "My new shop") });
    expect(readdirSync(join(ws, "clients", "acme"))).toEqual(["My new shop"]);
  });

  it("is the same code folder when it is added again by its path", async () => {
    const made = await create({ parent: "clients", name: "again" });
    const added = await call("POST", "/api/code-folders", { workspace: join(ws, "clients", "again") });
    expect(added.body).toEqual(made.body);
  });

  it("works when the workspace itself is reached through a link, and keeps its usual path", async () => {
    const linked = join(root, "linked-workspace");
    symlinkSync(ws, linked, "junction");
    setRuntimeConfig({ ...originalConfig, workspace: linked });
    const r = await create({ parent: "clients", name: "via-link" });
    expect(r.body).toMatchObject({ workspace: join(linked, "clients", "via-link") });
    expect(existsSync(join(ws, "clients", "via-link"))).toBe(true);
  });

  it("refuses every name that can't be a folder, and says why", async () => {
    const reasons: Array<[RegExp, unknown[]]> = [
      [/Type a name/, ["", "   ", undefined, 7]],
      [/at most 80/, ["x".repeat(81)]],
      [/can't contain/, ["a<b", "a>b", "a:b", 'a"b', "a/b", "a\\b", "a|b", "a?b", "a*b", "../up", "C:\\x"]],
      [/hidden character/, ["a\u0000b", "a\u001fb", "a\nb", "a\u007fb", "a\tb"]],
      // Every space but the plain one, zero-width and direction marks, blanks that are letters, half a character.
      [/hidden character/, ["a\u3000", "\u3000a", "a\u00a0b", "a\u2003b", "a\u2028b", "\ufeffa", "a\u200bb", "a\u200db", "a\u200fb", "\u202eb", "a\u2066b", "a\u00adb", "a\u3164", "a\u2800b", "a\ud800b"]],
      [/~ and a number/, ["SSH~1", "keys~2.txt", "a~10"]],
      [/start with a dot/, [".git", "..", "."]],
      [/end with a dot/, ["shop.", "shop .."]],
      [/Windows keeps/, ["con", "PRN", "aux", "Nul", "com1", "LPT9", "con.txt", "nul.tar.gz", "com1 .txt"]],
      [/installed packages/, ["node_modules", "Node_Modules"]],
      [/passwords or keys/, ["server.pem", "id_rsa", "secrets.json", "auth.json", "store.jks"]],
    ];
    for (const [reason, names] of reasons) {
      for (const name of names) {
        expect(await expectRefused({ parent: "clients", name }, 400, "invalid_name"), String(name)).toMatch(reason);
      }
    }
    await expectRefused(null, 400, "invalid_name");
  });

  it("allows ordinary names close to the refused ones", () => {
    for (const name of ["x".repeat(80), "console", "com10", "v1.2", "Café Ñandú", "日本", "עברית", "فارسی", "photos ❤️ 🎉", "notes ~ 2027", "v~1b", "secrets of tea", "node_modules2"]) {
      expect(typedFolderNameProblem(name), name).toBeNull();
    }
  });

  it("refuses a name that is a credential file only where it would be put", async () => {
    mkdirSync(join(ws, "age"));
    await expectRefused({ parent: "age", name: "keys.txt" }, 400, "invalid_name");
  });

  it("refuses a name already there: a folder, a file or a link, whatever it points at", async () => {
    symlinkSync(join(root, "outside"), join(ws, "escape"), "junction");
    writeFileSync(join(ws, "clients", "acme", "work.md"), "kept");
    for (const body of [{ parent: "clients", name: "acme" }, { parent: "", name: "notes.txt" }, { parent: "", name: "escape" }]) {
      await expectRefused(body, 409, "name_exists");
    }
  });

  it("refuses a parent the listing would not show, and never says which reason", async () => {
    symlinkSync(join(root, "outside"), join(ws, "escape"), "junction");
    symlinkSync(join(ws, "clients"), join(ws, "shortcut"), "junction");
    const errors = new Set<string>();
    for (const parent of [
      "..", "../outside", "clients/..", "clients/../clients", ".", "./clients", "clients/", "/clients", "clients\\acme",
      join(root, "outside"), root, join(ws, "clients", ".private"), join(ws, "missing"), "C:", "C:/", "/",
      "notes.txt", "missing", "clients/missing/deeper",
      "escape", "shortcut", "shortcut/acme",
      "clients/.private", "clients/node_modules", "clients/node_modules/pkg", "clients/node_modules.", "a\u0000b",
      undefined, null, 7, ["clients"],
    ]) {
      errors.add(await expectRefused({ parent, name: "new" }, 404, "parent_missing"));
    }
    expect(errors.size).toBe(1);
    expect(readdirSync(join(root, "outside"))).toEqual([]);
  });

  it("takes the folder away again when it can't be added, so the same name works next time", async () => {
    vi.spyOn(store as unknown as { persist: () => void }, "persist").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expectRefused({ parent: "clients", name: "retry" }, 500, "create_failed");
    expect((await create({ parent: "clients", name: "retry" })).status).toBe(200);
    expect(existsSync(join(ws, "clients", "retry"))).toBe(true);
  });

  it("leaves a folder something was put in when it can't be added", async () => {
    vi.spyOn(store, "create").mockImplementationOnce(() => {
      writeFileSync(join(ws, "clients", "busy", "kept.txt"), "kept");
      throw new Error("disk full");
    });
    expect((await create({ parent: "clients", name: "busy" })).status).toBe(500);
    expect(existsSync(join(ws, "clients", "busy", "kept.txt"))).toBe(true);
  });
});
