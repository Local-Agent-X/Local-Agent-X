import { describe, it, expect, afterAll, afterEach, beforeAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripOneDriveDocuments, isCloudStoragePath, migrateWorkspace, ensureWorkspaceLink } from "./workspace/lifecycle.js";
import { loadConfig } from "./config.js";
import { CAN_CREATE_DIRECTORY_LINK } from "./symlink-capabilities.test-helper.js";

function withEnvironment(overrides: Record<string, string | undefined>, run: () => void): void {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(overrides)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("browser identity isolation config migration", () => {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let configPath: string;

  beforeAll(() => {
    previousDataDir = process.env.LAX_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), "browser-isolation-config-"));
    process.env.LAX_DATA_DIR = dataDir;
    configPath = join(dataDir, "config.json");
  });

  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function writeConfig(browser: Record<string, unknown>): void {
    writeFileSync(configPath, JSON.stringify({
      authToken: "test-token",
      workspace: resolve("workspace"),
      sandboxModeMigrated: true,
      ...browser,
    }), "utf-8");
  }

  it("defaults fresh installs to the embedded in-app browser identity", () => {
    writeConfig({});

    const config = loadConfig();

    expect(config.browserMode).toBe("in-app");
    expect(JSON.parse(readFileSync(configPath, "utf-8")).browserMode).toBe("in-app");
  });

  it("upgrades the old untouched shared-context default to in-app once", () => {
    writeConfig({ browserPerSessionContext: false });

    expect(loadConfig().browserMode).toBe("in-app");
    const persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
    expect(persisted.browserMode).toBe("in-app");
    expect(persisted.browserPerSessionContext).toBeUndefined();
    expect(persisted.browserPerSessionContextMigrated).toBeUndefined();
  });

  it("does not persist environment overrides while migrating the browser default", () => {
    writeConfig({
      authToken: "disk-auth-token",
      openaiApiKey: "disk-provider-key",
      model: "disk-model",
      browserPerSessionContext: false,
    });
    withEnvironment({
      LAX_AUTH_TOKEN: "env-auth-token",
      OPENAI_API_KEY: "env-provider-key",
      LAX_MODEL: "env-model",
    }, () => {
      const runtime = loadConfig();
      expect(runtime.authToken).toBe("env-auth-token");
      expect(runtime.openaiApiKey).toBe("env-provider-key");
      expect(runtime.model).toBe("env-model");

      const persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
      expect(persisted.authToken).toBe("disk-auth-token");
      expect(persisted.openaiApiKey).toBe("disk-provider-key");
      expect(persisted.model).toBe("disk-model");
      expect(persisted.browserMode).toBe("in-app");
      expect(persisted.browserPerSessionContext).toBeUndefined();
    });
  });

  it("does not persist environment overrides through sandbox migration", () => {
    writeConfig({
      authToken: "disk-sandbox-auth",
      model: "disk-sandbox-model",
      sandboxMode: "host",
      sandboxModeMigrated: false,
      browserPerSessionContextMigrated: true,
    });

    withEnvironment({
      LAX_AUTH_TOKEN: "env-sandbox-auth",
      LAX_MODEL: "env-sandbox-model",
      LAX_DOCUMENTS_DIR: undefined,
    }, () => {
      const runtime = loadConfig();
      expect(runtime.authToken).toBe("env-sandbox-auth");
      expect(runtime.model).toBe("env-sandbox-model");
      expect(runtime.sandboxMode).toBe("guarded");

      const persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
      expect(persisted.authToken).toBe("disk-sandbox-auth");
      expect(persisted.model).toBe("disk-sandbox-model");
      expect(persisted.sandboxMode).toBe("guarded");
      expect(persisted.sandboxModeMigrated).toBe(true);
    });
  });

  it("never takes an xAI key as the OpenAI key: xAI resolves XAI_API_KEY itself", () => {
    writeFileSync(configPath, JSON.stringify({ workspace: resolve("workspace"), sandboxModeMigrated: true, browserPerSessionContextMigrated: true }), "utf-8");
    withEnvironment({ XAI_API_KEY: "ENV_XAI_ONLY", OPENAI_API_KEY: undefined, LAX_DOCUMENTS_DIR: undefined }, () => {
      expect(loadConfig().openaiApiKey).toBeUndefined();
    });
  });

  it("persists a generated auth token without persisting other env overlays", () => {
    writeFileSync(configPath, JSON.stringify({
      model: "disk-generated-auth-model",
      workspace: resolve("workspace"),
      sandboxModeMigrated: true,
      browserPerSessionContextMigrated: true,
    }), "utf-8");

    withEnvironment({
      LAX_AUTH_TOKEN: undefined,
      XAI_API_KEY: undefined,
      OPENAI_API_KEY: "ENV_GENERATED_AUTH_PROVIDER",
      LAX_MODEL: "ENV_GENERATED_AUTH_MODEL",
      LAX_DOCUMENTS_DIR: undefined,
    }, () => {
      const runtime = loadConfig();
      expect(runtime.authToken).toMatch(/^[a-f0-9]{64}$/);
      expect(runtime.openaiApiKey).toBe("ENV_GENERATED_AUTH_PROVIDER");
      expect(runtime.model).toBe("ENV_GENERATED_AUTH_MODEL");

      const persistedText = readFileSync(configPath, "utf-8");
      const persisted = JSON.parse(persistedText) as Record<string, unknown>;
      expect(persistedText).not.toContain("ENV_GENERATED_AUTH");
      expect(persisted.authToken).toBe(runtime.authToken);
      expect(persisted.openaiApiKey).toBeUndefined();
      expect(persisted.model).toBe("disk-generated-auth-model");
    });
  });

  it("keeps all env sentinels out of a fresh packaged-install migration", () => {
    const installDir = join(dataDir, "packaged-install");
    const documentsDir = join(dataDir, "packaged-documents");
    const expectedWorkspace = join(documentsDir, "Local Agent X", "workspace");
    mkdirSync(join(installDir, "workspace"), { recursive: true });
    mkdirSync(documentsDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      authToken: "disk-packaged-auth",
      openaiApiKey: "disk-packaged-provider",
      model: "disk-packaged-model",
      workspace: "./workspace",
      sandboxMode: "host",
      browserPerSessionContext: false,
    }), "utf-8");

    const previousCwd = process.cwd();
    process.chdir(installDir);
    try {
      withEnvironment({
        LAX_DOCUMENTS_DIR: documentsDir,
        LAX_WORKSPACE: undefined,
        LAX_AUTH_TOKEN: "ENV_AUTH_SENTINEL",
        XAI_API_KEY: "ENV_XAI_SENTINEL",
        OPENAI_API_KEY: "ENV_OPENAI_SENTINEL",
        LAX_MODEL: "ENV_MODEL_SENTINEL",
      }, () => {
        const runtime = loadConfig({ settleWorkspace: true });
        expect(runtime.authToken).toBe("ENV_AUTH_SENTINEL");
        expect(runtime.openaiApiKey).toBe("ENV_OPENAI_SENTINEL");
        expect(runtime.model).toBe("ENV_MODEL_SENTINEL");
        expect(runtime.workspace).toBe(expectedWorkspace);

        const persistedText = readFileSync(configPath, "utf-8");
        const persisted = JSON.parse(persistedText) as Record<string, unknown>;
        expect(persistedText).not.toContain("ENV_");
        expect(persisted.authToken).toBe("disk-packaged-auth");
        expect(persisted.openaiApiKey).toBe("disk-packaged-provider");
        expect(persisted.model).toBe("disk-packaged-model");
        expect(persisted.workspace).toBe(expectedWorkspace);
        expect(persisted.sandboxMode).toBe("guarded");
        expect(persisted.sandboxModeMigrated).toBe(true);
        expect(persisted.browserMode).toBe("in-app");
        expect(persisted.browserPerSessionContext).toBeUndefined();
        expect(persisted.browserPerSessionContextMigrated).toBeUndefined();
      });
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("preserves an explicit shared-context continuity choice", () => {
    writeConfig({
      browserPerSessionContext: false,
      browserPerSessionContextMigrated: true,
    });

    expect(loadConfig().browserMode).toBe("advanced-shared");
    const persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
    expect(persisted.browserPerSessionContext).toBeUndefined();
    expect(persisted.browserPerSessionContextMigrated).toBeUndefined();
  });

  it("preserves a canonical continuity choice without legacy authority", () => {
    writeConfig({
      browserMode: "continuity",
      browserPerSessionContext: false,
      browserPerSessionContextMigrated: true,
    });

    expect(loadConfig().browserMode).toBe("continuity");
    const persisted = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
    expect(persisted.browserMode).toBe("continuity");
    expect(persisted.browserPerSessionContext).toBeUndefined();
    expect(persisted.browserPerSessionContextMigrated).toBeUndefined();
  });

  it("honors an explicit non-default mode and never flips it to the in-app default", () => {
    writeConfig({ browserMode: "isolated" });

    expect(loadConfig().browserMode).toBe("isolated");
    expect(JSON.parse(readFileSync(configPath, "utf-8")).browserMode).toBe("isolated");
  });
});

// Regression: on Windows with OneDrive "Known Folder Move", the agent
// workspace was being placed under ...\OneDrive\Documents\Local Agent X, where
// the sync client locks files mid-write and breaks the atomic config rename.
// The workspace must map back to the real on-disk Documents.
describe("stripOneDriveDocuments", () => {
  it("drops the OneDrive segment before Documents (backslash paths)", () => {
    expect(stripOneDriveDocuments("C:\\Users\\alice\\OneDrive\\Documents\\Local Agent X"))
      .toBe("C:\\Users\\alice\\Documents\\Local Agent X");
  });

  it("handles forward-slash and trailing Documents", () => {
    expect(stripOneDriveDocuments("C:/Users/alice/OneDrive/Documents"))
      .toBe("C:/Users/alice/Documents");
  });

  it("is case-insensitive on the OneDrive segment", () => {
    expect(stripOneDriveDocuments("C:\\Users\\m\\onedrive\\Documents\\X"))
      .toBe("C:\\Users\\m\\Documents\\X");
  });

  it("leaves a non-OneDrive Documents path untouched", () => {
    const p = "C:\\Users\\alice\\Documents\\Local Agent X";
    expect(stripOneDriveDocuments(p)).toBe(p);
  });

  it("does NOT strip OneDrive when it isn't the Documents redirect (e.g. OneDrive\\Pictures)", () => {
    const p = "C:\\Users\\alice\\OneDrive\\Pictures\\foo";
    expect(stripOneDriveDocuments(p)).toBe(p);
  });
});

// macOS analogue: a workspace under a cloud-synced Documents gets its files
// evicted to dataless placeholders (blank generated media, broken atomic
// config writes), so it must relocate to local-only disk. isCloudStoragePath
// is the path-string half of detection (third-party File Providers + an
// already-resolved iCloud path); Apple's path-preserving Documents sync is
// caught separately by an inode-identity check.
describe("isCloudStoragePath", () => {
  it("matches a third-party File Provider path (~/Library/CloudStorage)", () => {
    expect(isCloudStoragePath("/Users/dev/Library/CloudStorage/OneDrive-Personal/Documents/Local Agent X"))
      .toBe(true);
  });

  it("matches a resolved iCloud CloudDocs path", () => {
    expect(isCloudStoragePath("/Users/dev/Library/Mobile Documents/com~apple~CloudDocs/Documents/Local Agent X"))
      .toBe(true);
  });

  it("leaves a plain local Documents path untouched", () => {
    expect(isCloudStoragePath("/Users/dev/Documents/Local Agent X")).toBe(false);
  });

  it("leaves the local-only ~/.lax workspace untouched", () => {
    expect(isCloudStoragePath("/Users/dev/.lax/workspace")).toBe(false);
  });
});

// Changing the workspace location in Settings must not strand the user's apps,
// images, and docs. migrateWorkspace moves them non-destructively (per-entry,
// merge dirs, never clobber); ensureWorkspaceLink runs it when the cwd link is
// retargeted to a new workspace at boot.
describe("migrateWorkspace (non-destructive merge)", () => {
  const temps: string[] = [];
  const mk = () => { const d = mkdtempSync(join(tmpdir(), "ws-mig-")); temps.push(d); return d; };
  afterEach(() => { for (const d of temps.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

  it("moves files from the old workspace into the new one", () => {
    const base = mk();
    const oldWs = join(base, "old"), newWs = join(base, "new");
    mkdirSync(join(oldWs, "apps", "demo"), { recursive: true });
    writeFileSync(join(oldWs, "apps", "demo", "index.html"), "<h1>hi</h1>");
    migrateWorkspace(oldWs, newWs);
    expect(readFileSync(join(newWs, "apps", "demo", "index.html"), "utf-8")).toBe("<h1>hi</h1>");
  });

  it("merges into an existing destination without clobbering its files", () => {
    const base = mk();
    const oldWs = join(base, "old"), newWs = join(base, "new");
    mkdirSync(join(oldWs, "apps"), { recursive: true });
    writeFileSync(join(oldWs, "apps", "a.txt"), "from-old");
    mkdirSync(join(newWs, "apps"), { recursive: true });
    writeFileSync(join(newWs, "apps", "a.txt"), "KEEP-new"); // collision
    writeFileSync(join(newWs, "apps", "b.txt"), "from-new");
    migrateWorkspace(oldWs, newWs);
    expect(readFileSync(join(newWs, "apps", "a.txt"), "utf-8")).toBe("KEEP-new"); // not clobbered
    expect(readFileSync(join(newWs, "apps", "b.txt"), "utf-8")).toBe("from-new"); // preserved
  });

  // 2026-08-31 incident: a soak server booted with LAX_WORKSPACE aimed at the
  // dev repo migrated the user's ENTIRE Documents workspace into the checkout
  // root; the FROM-checkout guard then (correctly) refused the return trip on
  // the next normal boot, stranding every app. Migrating INTO a checkout must
  // be refused the same way migrating FROM one is.
  it("refuses to migrate INTO a git checkout root", () => {
    const base = mk();
    const oldWs = join(base, "old"), repo = join(base, "repo");
    mkdirSync(join(oldWs, "apps", "demo"), { recursive: true });
    writeFileSync(join(oldWs, "apps", "demo", "index.html"), "<h1>hi</h1>");
    mkdirSync(join(repo, ".git"), { recursive: true });
    migrateWorkspace(oldWs, repo);
    expect(readFileSync(join(oldWs, "apps", "demo", "index.html"), "utf-8")).toBe("<h1>hi</h1>"); // untouched
    expect(existsSync(join(repo, "apps"))).toBe(false); // nothing moved in
  });
});

describe("ensureWorkspaceLink retargets + migrates on a workspace change", () => {
  const temps: string[] = [];
  const mk = () => { const d = mkdtempSync(join(tmpdir(), "ws-link-")); temps.push(d); return d; };
  afterEach(() => { for (const d of temps.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

  it.skipIf(!CAN_CREATE_DIRECTORY_LINK)("relinks the cwd workspace to the new location AND migrates the old contents", () => {
    const base = mk();
    const oldWs = join(base, "old-workspace");
    const newWs = join(base, "new-workspace");
    const link = join(base, "cwd-workspace"); // stand-in for <cwd>/workspace
    mkdirSync(join(oldWs, "apps", "demo"), { recursive: true });
    writeFileSync(join(oldWs, "apps", "demo", "index.html"), "<h1>old</h1>");

    symlinkSync(oldWs, link, process.platform === "win32" ? "junction" : "dir");

    ensureWorkspaceLink(newWs, link);

    expect(resolve(readlinkSync(link))).toBe(resolve(newWs));         // relinked
    expect(readFileSync(join(newWs, "apps", "demo", "index.html"), "utf-8")).toBe("<h1>old</h1>"); // migrated
  });

  it.skipIf(!CAN_CREATE_DIRECTORY_LINK)("refuses to retarget the workspace link onto a git checkout root", () => {
    const base = mk();
    const oldWs = join(base, "old-workspace");
    const repo = join(base, "repo"); // stand-in for a dev checkout
    const link = join(base, "cwd-workspace");
    mkdirSync(join(oldWs, "apps", "demo"), { recursive: true });
    writeFileSync(join(oldWs, "apps", "demo", "index.html"), "<h1>old</h1>");
    mkdirSync(join(repo, ".git"), { recursive: true });

    symlinkSync(oldWs, link, process.platform === "win32" ? "junction" : "dir");

    ensureWorkspaceLink(repo, link);

    expect(resolve(readlinkSync(link))).toBe(resolve(oldWs)); // link untouched
    expect(readFileSync(join(oldWs, "apps", "demo", "index.html"), "utf-8")).toBe("<h1>old</h1>"); // not migrated
    expect(existsSync(join(repo, "apps"))).toBe(false); // nothing moved into the repo
  });
});

// Forward-compat contract for loadConfig(): ~/.lax/config.json is shared by
// every installed binary on the machine, and a NEWER version may persist enum
// values an OLDER schema doesn't know. The old strict parse turned that into
// an uncaught ZodError at boot — the 2026-07-22 live failure: the dev server
// wrote browserMode:"in-app", and the installed app (older schema) crash-
// looped into its "broken build" recovery screen. Invalid fields must degrade
// to this binary's defaults, without rewriting the newer value on disk.
describe("loadConfig() forward-compat salvage", () => {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let configPath: string;

  beforeAll(() => {
    previousDataDir = process.env.LAX_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), "config-salvage-"));
    process.env.LAX_DATA_DIR = dataDir;
    configPath = join(dataDir, "config.json");
  });

  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("boots with defaults for a field holding a value only a newer schema knows", () => {
    writeFileSync(configPath, JSON.stringify({
      authToken: "test-token",
      workspace: resolve("workspace"),
      sandboxModeMigrated: true,
      browserMode: "mode-from-the-future",
      model: "test-model",
    }), "utf-8");

    const config = loadConfig();

    // Boot survived, the bad field fell back to this schema's default, and
    // the rest of the config was honored.
    expect(config.browserMode).toBe("in-app");
    expect(config.model).toBe("test-model");
    // The newer writer's value stays on disk for the newer binary to use.
    expect(JSON.parse(readFileSync(configPath, "utf-8")).browserMode).toBe("mode-from-the-future");
  });
});
