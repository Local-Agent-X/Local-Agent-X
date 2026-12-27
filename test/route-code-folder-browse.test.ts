/**
 * GET /api/code-folders/browse and making a folder where it leads: what a paired
 * phone sees when it picks a folder to code in. The file gate, the settings and the
 * disk are the real ones; only what the machine says about itself (its home folder,
 * its drives) is put in. Every refusal must read as a missing folder does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import type { ServerContext } from "../src/server-context.js";
import type { Project, ProjectStore } from "../src/agent-store/index.js";
import type { LAXConfig } from "../src/types.js";
import { getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { SecurityLayer, type FileAccessMode } from "../src/security/layer/index.js";
import { reloadSettings, saveSettings } from "../src/settings.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));
const { handleProjectRoutes } = await import("../src/routes/agents/projects.js");
const { machine } = await import("../src/routes/agents/code-folder-places.js");
const { FolderReach } = await import("../src/routes/agents/folder-reach.js");

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-code-folder-browse-")));
const home = join(base, "home");
const workspace = join(base, "project", "workspace");
const outside = join(base, "outside");
const drive = parse(base).root;
const NOT_AVAILABLE = { status: 404, body: { error: "That folder isn't available. Go back and choose another one.", code: "not_available" } };
const PARENT_MISSING = { status: 404, body: { error: "That location isn't available any more. Go back and choose another folder.", code: "parent_missing" } };

/** The 8.3 name Windows gave `path`, or "" where the disk keeps none. */
function shortName(path: string): string {
  if (process.platform !== "win32") return "";
  const short = execSync(`cmd /c for %I in ("${path}") do @echo %~sI`, { encoding: "utf8" }).trim();
  return short.toLowerCase() === path.toLowerCase() ? "" : short;
}

let savedConfig: LAXConfig;
let projects: Project[];

function dir(...parts: string[]): string {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

const store = () => ({
  list: () => projects,
  findByName: (name: string) => projects.find((p) => p.name === name),
  create: (fields: Partial<Project>) => {
    const p = { id: `proj-${projects.length + 1}`, createdAt: 1, updatedAt: 1, ...fields } as Project;
    projects.push(p);
    return p;
  },
}) as unknown as ProjectStore;

async function call(method: "GET" | "POST", path: string, body: unknown = {}) {
  const cap = mockResponse();
  await handleProjectRoutes(method, new URL(`http://test${path}`), mockJsonRequest(body), cap.res, { projectStore: store() } as unknown as ServerContext, "operator");
  return { status: cap.status, body: JSON.parse(cap.body) };
}
const browse = (path = "") => call("GET", `/api/code-folders/browse?path=${encodeURIComponent(path)}`);
const create = (parent: string, name: string) => call("POST", "/api/code-folders/new", { parent, name });
const names = (r: { body: { entries: Array<{ name: string }> } }) => r.body.entries.map((e) => e.name);
const setScope = (phoneFolderBrowsing: unknown) => saveSettings({ phoneFolderBrowsing });
const setFileAccess = (mode: FileAccessMode) => new SecurityLayer(workspace).setFileAccessMode(mode);
const codeFolder = (workspacePath: string, updatedAt: number): Project =>
  ({ id: `proj-${updatedAt}`, name: `p${updatedAt}`, description: "", workspace: workspacePath, codeFolder: true, agentIds: [], createdAt: 1, updatedAt });

beforeAll(() => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("LAX_DATA_DIR", join(home, ".lax"));
  for (const name of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial", "LAX_DOCUMENTS_DIR"]) vi.stubEnv(name, "");
  // The temp folder these tests work in is in the real AppData.
  vi.stubEnv("APPDATA", join(home, "AppData", "Roaming"));
  vi.stubEnv("LOCALAPPDATA", join(home, "AppData", "Local"));
  // The suite's setup points this at a temp folder; the listing of a real drive needs the real one.
  vi.stubEnv("ProgramData", join(parse(process.env.SystemRoot ?? "/").root, "ProgramData"));
  savedConfig = getRuntimeConfig();
});
beforeEach(() => {
  for (const name of readdirSync(base)) rmSync(join(base, name), { recursive: true, force: true });
  dir(home, ".lax");
  dir(workspace, "clients", "acme");
  dir(outside, "client");
  reloadSettings();
  projects = [];
  setRuntimeConfig({ ...savedConfig, workspace });
  vi.spyOn(machine, "home").mockReturnValue(home);
  vi.spyOn(machine, "drives").mockResolvedValue([drive]);
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => {
  vi.unstubAllEnvs();
  setRuntimeConfig(savedConfig);
  reloadSettings();
  rmSync(base, { recursive: true, force: true });
});

describe("workspace only", () => {
  it("is what an unset or unknown choice means: one place, and word that there is more", async () => {
    const only = { status: 200, body: { scope: "workspace", places: [{ name: "Workspace", path: workspace }], moreAvailable: true } };
    expect(await browse()).toEqual(only);
    for (const odd of ["everything", true, null]) {
      setScope(odd);
      expect(await browse(), String(odd)).toEqual(only);
      expect(await browse(outside), String(odd)).toEqual(NOT_AVAILABLE);
    }
    setScope("workspace");
    expect(await browse()).toEqual(only);
  });

  it("lists the folders of a workspace folder by name, whatever the case, and never a file", async () => {
    for (const name of ["beta", "Alpha", "Zed", ".git", "node_modules", "server.pem"]) dir(workspace, name);
    writeFileSync(join(workspace, "notes.txt"), "mine");
    symlinkSync(outside, join(workspace, "escape"), "junction");
    const r = await browse(workspace);
    expect(r).toEqual({
      status: 200,
      body: {
        scope: "workspace", path: workspace, parent: null, canUse: true, canCreate: true,
        entries: ["Alpha", "beta", "clients", "Zed"].map((name) => ({ name, path: join(workspace, name) })),
      },
    });
    const nested = await browse(join(workspace, "clients"));
    expect(nested.body).toMatchObject({ parent: workspace, entries: [{ name: "acme", path: join(workspace, "clients", "acme") }] });
  });

  it("answers the same for a path outside, missing, linked, hidden or no folder", async () => {
    writeFileSync(join(workspace, "notes.txt"), "mine");
    dir(workspace, ".private");
    symlinkSync(outside, join(workspace, "escape"), "junction");
    for (const path of [
      outside, home, drive, dirname(workspace), join(workspace, "missing"), join(workspace, "notes.txt"), join(workspace, ".private"),
      join(workspace, "escape"), join(workspace, "escape", "client"), `${workspace}/../../outside`, "clients", ".", "\\\\server\\share", "a\u0000b", `${workspace}\u0000`,
    ]) {
      expect(await browse(path), path).toEqual(NOT_AVAILABLE);
    }
  });

  it("makes a folder in an absolute parent inside it, and nowhere outside", async () => {
    const made = await create(join(workspace, "clients"), "garden");
    expect(made).toMatchObject({ status: 200, body: { name: "garden", workspace: join(workspace, "clients", "garden") } });
    for (const parent of [outside, home, dirname(workspace)]) expect(await create(parent, "new"), parent).toEqual(PARENT_MISSING);
    expect(readdirSync(outside)).toEqual(["client"]);
  });
});

describe("whole computer: where to start", () => {
  beforeEach(() => setScope("computer"));

  it("offers the workspace, the user's own folders, where projects are, then the drives", async () => {
    for (const name of ["Downloads", "Documents", "Desktop"]) dir(home, name);
    projects = [codeFolder(dir(outside, "dev", "one"), 1), codeFolder(dir(outside, "sites", "two"), 2)];
    expect(await browse()).toEqual({
      status: 200,
      body: {
        scope: "computer",
        places: [
          { name: "Workspace", path: workspace },
          { name: "Home", path: home },
          { name: "Desktop", path: join(home, "Desktop") },
          { name: "Documents", path: join(home, "Documents") },
          { name: "Downloads", path: join(home, "Downloads") },
          { name: "sites", path: join(outside, "sites") },
          { name: "dev", path: join(outside, "dev") },
          { name: drive === "/" ? "Computer" : `${drive.slice(0, 2)} drive`, path: drive },
        ],
      },
    });
  });

  it("takes at most five project parents, each once, none that is already a place, a drive, gone or a chat project's", async () => {
    dir(home, "Desktop");
    const at = (parent: string, name: string, n: number) => codeFolder(dir(outside, parent, name), n);
    projects = [
      ...[1, 2, 3, 4, 5, 6].map((n) => at(`dev${n}`, "x", n)),
      at("dev6", "y", 7),
      codeFolder(dir(home, "in-home"), 8),
      codeFolder(dir(home, "Desktop", "on-desktop"), 9),
      codeFolder(dir(workspace, "clients"), 10),
      codeFolder(join(drive, "at-the-top"), 11),
      codeFolder(join(outside, "gone", "x"), 12),
      { ...codeFolder(dir(outside, "chat", "x"), 13), codeFolder: undefined },
    ];
    const places = (await browse()).body.places.map((p: { name: string }) => p.name);
    expect(places).toEqual(["Workspace", "Home", "Desktop", "dev6", "dev5", "dev4", "dev3", "dev2", expect.any(String)]);
  });

  it("tells two places of the same name apart", async () => {
    projects = [codeFolder(dir(outside, "a", "dev", "x"), 2), codeFolder(dir(outside, "b", "dev", "x"), 1)];
    const found = (await browse()).body.places.filter((p: { name: string }) => p.name.startsWith("dev"));
    expect(found.map((p: { name: string }) => p.name)).toEqual(["dev", `dev (${join(outside, "b")})`]);
  });

  it("finds a folder Windows moved into OneDrive, and prefers one that is where it always was", async () => {
    dir(home, "OneDrive", "Desktop");
    dir(home, "OneDrive", "Downloads");
    dir(home, "Downloads");
    const elsewhere = dir(outside, "Business Drive");
    vi.stubEnv("OneDriveCommercial", elsewhere);
    dir(elsewhere, "Documents");
    const pathOf = async (name: string) => (await browse()).body.places.find((p: { name: string }) => p.name === name)?.path;
    try {
      expect(await pathOf("Desktop")).toBe(join(home, "OneDrive", "Desktop"));
      expect(await pathOf("Downloads")).toBe(join(home, "Downloads"));
      expect(await pathOf("Documents")).toBe(join(elsewhere, "Documents"));
      vi.stubEnv("LAX_DOCUMENTS_DIR", dir(outside, "My Papers"));
      expect(await pathOf("Documents")).toBe(join(outside, "My Papers"));
    } finally {
      vi.stubEnv("OneDriveCommercial", "");
      vi.stubEnv("LAX_DOCUMENTS_DIR", "");
    }
  });

  it("leaves out a place File Access refuses", async () => {
    for (const name of ["Desktop", "Documents"]) dir(home, name);
    projects = [codeFolder(dir(outside, "dev", "one"), 1)];
    const placeNames = async () => (await browse()).body.places.map((p: { name: string }) => p.name);
    setFileAccess("common");
    expect(await placeNames()).toEqual(["Workspace", "Desktop", "Documents"]);
    setFileAccess("workspace");
    expect(await placeNames()).toEqual(["Workspace"]);
  });

  it("asks a real machine for its drives", async () => {
    vi.mocked(machine.drives).mockRestore();
    expect(await machine.drives()).toContain(drive);
  });
});

describe("whole computer: a folder's folders", () => {
  beforeEach(() => setScope("computer"));

  it("lists what File Access lets the agent read, in each of its modes", async () => {
    const documents = dir(home, "Documents");
    dir(documents, "letters");
    setFileAccess("unrestricted");
    expect(names(await browse(outside))).toEqual(["client"]);
    expect(names(await browse(documents))).toEqual(["letters"]);
    setFileAccess("common");
    expect(await browse(outside)).toEqual(NOT_AVAILABLE);
    expect(await browse(home)).toEqual(NOT_AVAILABLE);
    expect(names(await browse(documents))).toEqual(["letters"]);
    setFileAccess("workspace");
    expect(await browse(documents)).toEqual(NOT_AVAILABLE);
    expect(names(await browse(workspace))).toEqual(["clients"]);
  });

  it("leaves out files, links, dot folders, node_modules and folders the credential catalog names, and opens none of them", async () => {
    writeFileSync(join(outside, "photo.png"), "x");
    symlinkSync(home, join(outside, "way-home"), "junction");
    for (const hidden of [".ssh", ".config", "node_modules", "legacy_credentials", "id_rsa"]) dir(outside, hidden, "inner");
    expect(names(await browse(outside))).toEqual(["client"]);
    for (const path of ["photo.png", "way-home", "way-home/Documents", ".ssh", ".config/inner", "node_modules/inner", "legacy_credentials/inner", "id_rsa", "missing"]) {
      expect(await browse(join(outside, path)), path).toEqual(NOT_AVAILABLE);
    }
  });

  it("does not follow a link out of what File Access allows", async () => {
    setFileAccess("common");
    const documents = dir(home, "Documents");
    symlinkSync(outside, join(documents, "shortcut"), "junction");
    expect(names(await browse(documents))).toEqual([]);
    expect(await browse(join(documents, "shortcut"))).toEqual(NOT_AVAILABLE);
    expect(await create(join(documents, "shortcut"), "new")).toEqual(PARENT_MISSING);
  });

  it("never opens the app's data folder, whatever it is called", async () => {
    const data = dir(outside, "agent-data");
    dir(data, "holdout");
    vi.stubEnv("LAX_DATA_DIR", data);
    saveSettings({ phoneFolderBrowsing: "computer" });
    try {
      expect(names(await browse(outside))).toEqual(["client"]);
      expect(await browse(join(data, "holdout"))).toEqual(NOT_AVAILABLE);
    } finally {
      vi.stubEnv("LAX_DATA_DIR", join(home, ".lax"));
    }
  });

  it("never opens the app's data folder when it is set up by its short name", async (ctx) => {
    const data = dir(outside, "agent-data-folder");
    dir(data, "holdout");
    const short = shortName(data);
    if (!short) return ctx.skip();
    vi.stubEnv("LAX_DATA_DIR", short);
    saveSettings({ phoneFolderBrowsing: "computer" });
    try {
      expect(names(await browse(outside))).toEqual(["client"]);
      for (const path of [data, short, join(data, "holdout")]) expect(await browse(path), path).toEqual(NOT_AVAILABLE);
    } finally {
      vi.stubEnv("LAX_DATA_DIR", join(home, ".lax"));
    }
  });

  it("works in a workspace set up by its short name", async (ctx) => {
    const long = dir(base, "project", "workspace with a long name", "clients");
    const short = shortName(dirname(long));
    if (!short) return ctx.skip();
    setRuntimeConfig({ ...savedConfig, workspace: short });
    for (const mode of ["workspace", "unrestricted"] as const) {
      setFileAccess(mode);
      expect(names(await browse(short)), mode).toEqual(["clients"]);
      expect((await create(join(short, "clients"), `made in ${mode}`)).status, mode).toBe(200);
    }
  });

  // The folder is decided on, then read: what was swapped in between is not what was decided on.
  it("shows and makes nothing in a folder swapped for a link after it was decided on", async () => {
    const other = dir(base, "elsewhere");
    dir(other, "private");
    const reach = new FolderReach([]);
    for (const at of [join(workspace, "clients"), dir(outside, "client")]) {
      dir(at, "mine");
      const folder = (await reach.folderAt(at))!;
      expect(reach.shows(folder, "mine"), at).toBe(true);
      rmSync(at, { recursive: true });
      symlinkSync(other, at, "junction");
      expect(reach.shows(folder, "private"), at).toBe(false);
      expect(reach.newFolderPath(folder, "new"), at).toBeNull();
    }
  });

  it("goes up a folder at a time, and stops at the top of a place and where the one above is refused", async () => {
    const parentOf = async (path: string) => (await browse(path)).body.parent;
    expect(await parentOf(join(outside, "client"))).toBe(outside);
    for (const top of [workspace, home, drive]) expect(await parentOf(top), top).toBeNull();
    setFileAccess("common");
    const beside = dir(base, "project", "beside");
    expect(await parentOf(beside)).toBe(dirname(beside));
    expect(await parentOf(dirname(beside))).toBeNull();
  });

  it("cuts a very big folder after a thousand folders, by name, and says so", async () => {
    const big = dir(outside, "big");
    for (let i = 0; i < 1000; i++) mkdirSync(join(big, `f${String(i).padStart(4, "0")}`));
    const full = await browse(big);
    expect(full.body.entries).toHaveLength(1000);
    expect(full.body).not.toHaveProperty("truncated");
    mkdirSync(join(big, "zz-last"));
    const cut = await browse(big);
    expect(cut.body.truncated).toBe(true);
    expect(names(cut).at(-1)).toBe("f0999");
  }, 30_000);

  it.runIf(process.platform === "win32")("refuses a network, device or short spelling without opening it", async () => {
    for (const path of ["\\\\server\\share", "\\\\?\\C:\\", "\\\\.\\C:\\", "C:", outside.toUpperCase(), `${outside}\\`, `${outside}.`, `${outside}::$INDEX_ALLOCATION`]) {
      expect(await browse(path), path).toEqual(NOT_AVAILABLE);
    }
  });

  it("keeps one spelling for a workspace set up through a link", async () => {
    const linked = join(base, "linked-workspace");
    symlinkSync(workspace, linked, "junction");
    setRuntimeConfig({ ...savedConfig, workspace: linked });
    expect((await browse()).body.places[0]).toEqual({ name: "Workspace", path: linked });
    expect((await browse(join(workspace, "clients"))).body).toMatchObject({ path: join(linked, "clients"), parent: linked });
    expect((await create(join(workspace, "clients"), "garden")).body.workspace).toBe(join(linked, "clients", "garden"));
  });
});

describe.runIf(process.platform === "win32")("whole computer: the folders of Windows itself", () => {
  beforeEach(() => setScope("computer"));
  const local = join(home, "AppData", "Local");

  it("leaves them out of a listing, and opens none by its path", async () => {
    dir(home, "projects", "Windows", "AppData");
    dir(local, "Programs");
    expect(names(await browse(home))).toEqual(["projects"]);
    expect(names(await browse(join(home, "projects")))).toEqual(["Windows"]);
    expect(names(await browse(join(home, "projects", "Windows")))).toEqual(["AppData"]);
    for (const path of [dirname(local), local, join(local, "Programs")]) expect(await browse(path), path).toEqual(NOT_AVAILABLE);
    const top = names(await browse(parse(process.env.SystemRoot!).root)).map((name) => name.toLowerCase());
    expect(top).toContain("users");
    for (const name of ["windows", "programdata", "program files", "$recycle.bin", "system volume information"]) expect(top, name).not.toContain(name);
    for (const name of ["SystemRoot", "ProgramData", "ProgramFiles"]) expect(await browse(realpathSync.native(process.env[name]!)), name).toEqual(NOT_AVAILABLE);
  });

  it("lets none be made, and answers the same whether or not it is there", async () => {
    // Making a folder is allowed in the home folder's Documents, so that is where this AppData is.
    const documents = dir(home, "Documents");
    vi.stubEnv("LOCALAPPDATA", join(documents, "Local"));
    try {
      const missing = await create(documents, "local");
      expect(missing).toMatchObject({ status: 400, body: { code: "invalid_name", error: expect.stringMatching(/Windows keeps/) } });
      expect(existsSync(join(documents, "Local"))).toBe(false);
      expect(await create(join(documents, "Local"), "new")).toEqual(PARENT_MISSING);
      dir(documents, "Local");
      expect(await create(documents, "local")).toEqual(missing);
      expect(await create(join(documents, "Local"), "new")).toEqual(PARENT_MISSING);
    } finally {
      vi.stubEnv("LOCALAPPDATA", local);
    }
  });

  it("keeps a saved code folder in one reachable from where it starts, and nothing beside it", async () => {
    const saved = dir(local, "dev", "one");
    dir(saved, "src", "AppData");
    dir(local, "dev", "two");
    const place = { name: "dev", path: join(local, "dev") };
    projects = [codeFolder(saved, 1)];
    expect((await browse()).body.places).toContainEqual(place);
    expect((await browse(place.path)).body).toMatchObject({ parent: null, canCreate: false, entries: [{ name: "one", path: saved }] });
    expect((await browse(saved)).body).toMatchObject({ parent: place.path, canUse: true });
    expect(names(await browse(join(saved, "src")))).toEqual(["AppData"]);
    for (const path of [local, join(local, "dev", "two")]) expect(await browse(path), path).toEqual(NOT_AVAILABLE);
    expect(names(await browse(home))).toEqual([]);
    projects = [];
    expect(await browse(saved)).toEqual(NOT_AVAILABLE);
  });

  it("keeps a workspace in one, by its own path or through a link", async () => {
    const inside = dir(local, "agent", "workspace");
    dir(inside, "Windows", "AppData");
    const linked = join(base, "linked-workspace");
    symlinkSync(inside, linked, "junction");
    for (const workspacePath of [inside, linked]) {
      setRuntimeConfig({ ...savedConfig, workspace: workspacePath });
      for (const scope of ["workspace", "computer"]) {
        setScope(scope);
        expect((await browse()).body.places[0], scope).toEqual({ name: "Workspace", path: workspacePath });
        expect(names(await browse(workspacePath)), scope).toEqual(["Windows"]);
        expect(names(await browse(join(workspacePath, "Windows"))), scope).toEqual(["AppData"]);
        expect((await create(workspacePath, "ProgramData")).status, scope).toBe(200);
        rmSync(join(inside, "ProgramData"), { recursive: true });
      }
      expect((await browse(join(inside, "Windows"))).status).toBe(200);
      expect(await browse(dirname(inside))).toEqual(NOT_AVAILABLE);
    }
  });
});

describe("whole computer: making a folder", () => {
  beforeEach(() => setScope("computer"));

  it("makes one where File Access lets a file be written, and says beforehand where it does", async () => {
    const documents = dir(home, "Documents");
    const cases: Array<[FileAccessMode, string, boolean]> = [
      ["unrestricted", documents, true], ["unrestricted", outside, false], ["unrestricted", workspace, true],
      ["common", documents, false], ["common", workspace, true], ["workspace", workspace, true],
    ];
    for (const [i, [mode, parent, allowed]] of cases.entries()) {
      const label = `${mode} ${parent}`;
      setFileAccess(mode);
      expect((await browse(parent)).body, label).toMatchObject({ canUse: true, canCreate: allowed });
      const made = await create(parent, `new ${i}`);
      if (allowed) expect(made, label).toMatchObject({ status: 200, body: { name: `new ${i}`, workspace: join(parent, `new ${i}`) } });
      else expect(made, label).toEqual(PARENT_MISSING);
      expect(existsSync(join(parent, `new ${i}`)), label).toBe(allowed);
    }
  });

  it("keeps the same rules for a name", async () => {
    const documents = dir(home, "Documents");
    dir(documents, "age");
    writeFileSync(join(documents, "taken"), "x");
    for (const [parent, name, status, code] of [
      [documents, "a/b", 400, "invalid_name"], [documents, ".git", 400, "invalid_name"], [documents, "server.pem", 400, "invalid_name"],
      [join(documents, "age"), "keys.txt", 400, "invalid_name"], [documents, "my_id_rsa_copy", 400, "invalid_name"], [documents, "taken", 409, "name_exists"],
    ] as const) {
      expect(await create(parent, name), name).toMatchObject({ status, body: { code } });
    }
    expect(readdirSync(documents).sort()).toEqual(["age", "taken"]);
  });

  it("answers a name the listing hides the same whether or not it is there", async () => {
    const documents = dir(home, "Documents");
    const short = shortName(dir(documents, ".ssh")) || join(documents, "SSH~1");
    for (const [parent, name] of [
      [documents, ".ssh"], [documents, basename(short)], [documents, "my_id_rsa_copy"], [documents, "server.pem"], [dir(documents, "age"), "keys.txt"],
    ]) {
      rmSync(join(parent, name), { recursive: true, force: true });
      const missing = await create(parent, name);
      dir(parent, name === basename(short) ? ".ssh" : name);
      expect(missing, name).toMatchObject({ status: 400, body: { code: "invalid_name" } });
      expect(await create(parent, name), name).toEqual(missing);
    }
  });

  it("does not say that the app's data folder is there", async () => {
    const data = dir(home, "Documents", "agent-data");
    vi.stubEnv("LAX_DATA_DIR", data);
    saveSettings({ phoneFolderBrowsing: "computer" });
    try {
      expect(await create(dirname(data), basename(data))).toMatchObject({ status: 400, body: { code: "invalid_name" } });
    } finally {
      vi.stubEnv("LAX_DATA_DIR", join(home, ".lax"));
    }
  });

  it("is confined again by the next request once the user goes back to the workspace", async () => {
    const documents = dir(home, "Documents");
    expect((await browse(documents)).status).toBe(200);
    expect((await create(documents, "before")).status).toBe(200);
    setScope("workspace");
    expect(await browse(documents)).toEqual(NOT_AVAILABLE);
    expect(await create(documents, "after")).toEqual(PARENT_MISSING);
    expect(readdirSync(documents).map((n) => basename(n))).toEqual(["before"]);
  });
});
