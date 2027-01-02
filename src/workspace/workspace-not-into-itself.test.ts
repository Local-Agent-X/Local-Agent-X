// 2027-01-01: a saved workspace of "./workspace", which was a link to the
// Documents workspace, made the running app migrate that workspace into itself.
// No file was lost, every empty folder was, and the app hung on the walk. A
// folder is never merged into itself, and only the app's start moves one.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRuntimeConfig, loadConfig, saveConfig, setRuntimeConfig } from "../config.js";
import { startConfigWatcher } from "../server/lifecycle.js";
import { CAN_CREATE_DIRECTORY_LINK } from "../symlink-capabilities.test-helper.js";
import { migrateWorkspace } from "./lifecycle.js";

const ENV = ["LAX_DATA_DIR", "LAX_WORKSPACE", "LAX_DOCUMENTS_DIR"];
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const savedConfig = getRuntimeConfig();
const savedCwd = process.cwd();
const temps: string[] = [];
const linkDir = (target: string, at: string) => symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

afterEach(() => {
  process.chdir(savedCwd);
  setRuntimeConfig(savedConfig);
  for (const k of ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of temps.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* a watcher may hold it a moment */ } }
});

/** An installed app whose install folder links to its Documents workspace, with
 *  files and empty folders in it, and the settings file pointing at `workspace`. */
function installedApp(workspace: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ws-itself-")));
  temps.push(base);
  const docs = join(base, "docs"), install = join(base, "install"), data = join(base, "data");
  const real = join(docs, "Local Agent X", "workspace");
  for (const d of [join(real, "models", "text_encoders"), join(real, "images"), join(real, "apps", "demo"), install, data]) mkdirSync(d, { recursive: true });
  writeFileSync(join(real, "apps", "demo", "index.html"), "hi");
  linkDir(real, join(install, "workspace"));
  const configFile = join(data, "config.json");
  const save = (extra: object) => writeFileSync(configFile, JSON.stringify({ authToken: "t", sandboxModeMigrated: true, browserMode: "in-app", ...extra }));
  save({ workspace });
  process.chdir(install);
  process.env.LAX_DATA_DIR = data;
  process.env.LAX_DOCUMENTS_DIR = docs;
  delete process.env.LAX_WORKSPACE;
  return {
    base, real, install, data, save,
    saved: () => JSON.parse(readFileSync(configFile, "utf-8")).workspace,
    expectWhole: () => {
      for (const kept of ["models/text_encoders", "images", "apps/demo/index.html"]) expect(existsSync(join(real, kept)), kept).toBe(true);
      expect(realpathSync(join(install, "workspace"))).toBe(real);
    },
  };
}

describe.skipIf(!CAN_CREATE_DIRECTORY_LINK)("a workspace is never merged into itself", () => {
  it("through a link, in either direction, and for a linked folder inside it", () => {
    const app = installedApp("./workspace");
    migrateWorkspace(join(app.install, "workspace"), app.real);
    migrateWorkspace(app.real, join(app.install, "workspace"));
    app.expectWhole();

    const other = join(app.base, "other");
    mkdirSync(other);
    linkDir(join(app.real, "images"), join(other, "images"));
    migrateWorkspace(app.real, other);
    expect(existsSync(join(app.real, "images"))).toBe(true);
    expect(lstatSync(join(other, "images")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(other, "apps/demo/index.html"), "utf-8")).toBe("hi");
  });

  it("when the app starts with the default written over its place, and the place is recorded again", () => {
    const app = installedApp("./workspace");
    expect(loadConfig({ settleWorkspace: true }).workspace).toBe(app.real);
    expect(app.saved()).toBe(app.real);
    app.expectWhole();
  });
});

describe.skipIf(!CAN_CREATE_DIRECTORY_LINK)("only the app's start moves a workspace", () => {
  it("reading the settings moves, links and records nothing", () => {
    const app = installedApp("./workspace");
    const elsewhere = join(app.base, "elsewhere");
    loadConfig();
    expect(app.saved()).toBe("./workspace");
    app.save({ workspace: elsewhere });
    expect(loadConfig().workspace).toBe(elsewhere);
    expect(existsSync(elsewhere)).toBe(false);
    // A place no workspace may have is not used, and is left as saved.
    app.save({ workspace: app.data.slice(0, 1) === "/" ? "/" : app.data.slice(0, 3) });
    expect(loadConfig().workspace).toBe("./workspace");
    expect(app.saved()).not.toBe("./workspace");
    app.expectWhole();
  });

  it("a settings change in the running app waits for the next start, and other saves keep it", async () => {
    const app = installedApp("placeholder");
    app.save({ workspace: app.real, model: "before" });
    setRuntimeConfig(loadConfig({ settleWorkspace: true }));
    const watcher = startConfigWatcher(app.data);
    try {
      const chosen = join(app.base, "chosen");
      app.save({ workspace: chosen, model: "after" });
      await expect.poll(() => getRuntimeConfig().model, { timeout: 15_000 }).toBe("after");
      expect(getRuntimeConfig().workspace).toBe(app.real);
      expect(existsSync(chosen)).toBe(false);
      saveConfig(getRuntimeConfig());
      expect(app.saved()).toBe(chosen);
      app.expectWhole();

      expect(loadConfig({ settleWorkspace: true }).workspace).toBe(chosen);
      expect(readFileSync(join(chosen, "apps/demo/index.html"), "utf-8")).toBe("hi");
    } finally {
      watcher.stop();
    }
  });
});
