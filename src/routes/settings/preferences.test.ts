import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handlePreferencesRoutes } from "./preferences.js";
import { loadConfig, setRuntimeConfig, getConfigPath, getRuntimeConfig } from "../../config.js";
import { reloadSettings, settingsPath } from "../../settings.js";
import { cronJobView } from "../bridges/cron/job-view.js";
import type { LAXConfig } from "../../types.js";

const routeMocks = vi.hoisted(() => ({
  broadcastAll: vi.fn(() => 2),
  closeAllBrowsers: vi.fn(async () => undefined),
}));

vi.mock("../../chat-ws/index.js", () => ({ broadcastAll: routeMocks.broadcastAll }));
vi.mock("../../browser/index.js", () => ({ closeAllBrowsers: routeMocks.closeAllBrowsers }));

// ── SV-5 regression: config hot-reload split-brain ──
//
// The config disk-watcher hot-reloads via setRuntimeConfig(loadConfig()),
// which swaps _runtimeConfig to a NEW object. Request handlers, however,
// captured the boot-time config object as ctx.config. Before the fix the
// settings POST persisted ctx.config, so a hand edit made directly in
// config.json (already live via the watcher) was silently clobbered with
// the stale pre-reload snapshot the next time the user saved any setting.
//
// This drives the real POST /api/settings handler through that exact
// sequence and asserts the hand edit survives.

function makeReq(body: unknown, token?: string): Readable & { headers: Record<string, string> } {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = token ? { authorization: `Bearer ${token}` } : {};
  return req;
}

function makeRes() {
  const res = {
    statusCode: 0,
    body: "",
    writeHead(status: number) { res.statusCode = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  return res;
}

describe("POST /api/settings persists the live runtime config, not the stale boot object", () => {
  let suiteLaxDir: string;
  let savedLaxDir: string | undefined;
  let savedRuntime: LAXConfig | undefined;

  beforeAll(() => {
    savedLaxDir = process.env.LAX_DATA_DIR;
    suiteLaxDir = mkdtempSync(join(tmpdir(), "sv5-preferences-test-"));
    process.env.LAX_DATA_DIR = suiteLaxDir;
    try { savedRuntime = loadConfig(); } catch { savedRuntime = undefined; }
  });

  afterAll(() => {
    if (savedRuntime) setRuntimeConfig(savedRuntime);
    if (savedLaxDir === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = savedLaxDir;
    rmSync(suiteLaxDir, { recursive: true, force: true });
  });

  it("reads a stored \"ollama\" back as local, the provider it names, and leaves the file as it is", async () => {
    const stored = JSON.stringify({ provider: "ollama", model: "llama3:8b" });
    writeFileSync(settingsPath(), stored);
    reloadSettings();
    try {
      const res = makeRes();
      await handlePreferencesRoutes("GET", new URL("http://127.0.0.1/api/settings"), makeReq({}) as never, res as never, { dataDir: suiteLaxDir, config: getRuntimeConfig() } as never, "operator");
      expect(JSON.parse(res.body)).toMatchObject({ provider: "local", model: "llama3:8b" });
      expect(readFileSync(settingsPath(), "utf8")).toBe(stored);
    } finally {
      rmSync(settingsPath(), { force: true });
      reloadSettings();
    }
    // A job's own pick reads the same way on the Missions page.
    const job = { id: "j", provider: "ollama", model: "llama3:8b" };
    expect(cronJobView(job as never)).toMatchObject({ provider: "local", model: "llama3:8b" });
    expect(job.provider).toBe("ollama");
  });

  it("keeps a config.json hand edit picked up by the hot-reload watcher", async () => {
    // 1. Boot: ctx.config === _runtimeConfig === the boot object.
    const bootConfig = loadConfig();
    setRuntimeConfig(bootConfig);
    expect(bootConfig.maxIterations).toBe(160); // schema default

    // 2. User hand-edits config.json directly, then the disk-watcher fires:
    //    setRuntimeConfig(loadConfig()) swaps _runtimeConfig to a NEW object.
    const configPath = getConfigPath();
    const onDisk = JSON.parse(readFileSync(configPath, "utf-8"));
    onDisk.maxIterations = 299; // the hand edit
    writeFileSync(configPath, JSON.stringify(onDisk, null, 2), "utf-8");
    setRuntimeConfig(loadConfig()); // hot-reload → fresh object, ctx.config now stale

    // ctx.config is still the boot object (maxIterations 160) — the split-brain.
    const ctx = { config: bootConfig, dataDir: suiteLaxDir } as unknown as Parameters<typeof handlePreferencesRoutes>[4];

    // 3. User saves an unrelated runtime setting via the UI.
    const req = makeReq({ maxSubAgents: 7 });
    const res = makeRes();
    const handled = await handlePreferencesRoutes(
      "POST",
      new URL("http://127.0.0.1/api/settings"),
      req as unknown as Parameters<typeof handlePreferencesRoutes>[2],
      res as unknown as Parameters<typeof handlePreferencesRoutes>[3],
      ctx,
      "operator",
    );
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    // 4. The POST persists the setting AND preserves the hand edit.
    const persisted = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(persisted.maxSubAgents).toBe(7); // the new save landed
    expect(persisted.maxIterations).toBe(299); // hand edit NOT clobbered
  });

  it("keeps a new port saved together with a live setting (the live save used to put the old one back)", async () => {
    const config = loadConfig();
    setRuntimeConfig(config);
    const oldPort = config.port;
    const newPort = oldPort === 8123 ? 8124 : 8123;
    const ctx = { config, dataDir: suiteLaxDir } as unknown as Parameters<typeof handlePreferencesRoutes>[4];
    const res = makeRes();
    await handlePreferencesRoutes(
      "POST",
      new URL("http://127.0.0.1/api/settings"),
      makeReq({ port: newPort, maxSubAgents: 5 }, config.authToken) as unknown as Parameters<typeof handlePreferencesRoutes>[2],
      res as unknown as Parameters<typeof handlePreferencesRoutes>[3],
      ctx,
      "operator",
    );
    expect(res.statusCode).toBe(200);
    const persisted = JSON.parse(readFileSync(getConfigPath(), "utf-8"));
    expect(persisted.maxSubAgents).toBe(5);
    expect(persisted.port).toBe(newPort);
  });

  it("saves the time limit per request live: a value, 0 for no limit, and drops a negative", async () => {
    const config = loadConfig();
    setRuntimeConfig(config);
    expect(config.requestTimeLimitMinutes).toBe(120); // schema default: 2 hours
    const ctx = { config, dataDir: suiteLaxDir } as unknown as Parameters<typeof handlePreferencesRoutes>[4];
    const post = async (body: unknown) => {
      const res = makeRes();
      await handlePreferencesRoutes(
        "POST",
        new URL("http://127.0.0.1/api/settings"),
        makeReq(body, config.authToken) as unknown as Parameters<typeof handlePreferencesRoutes>[2],
        res as unknown as Parameters<typeof handlePreferencesRoutes>[3],
        ctx,
        "operator",
      );
      return res.statusCode;
    };
    expect(await post({ requestTimeLimitMinutes: 300 })).toBe(200);
    expect(getRuntimeConfig().requestTimeLimitMinutes).toBe(300);
    expect(await post({ requestTimeLimitMinutes: 0 })).toBe(200);
    expect(getRuntimeConfig().requestTimeLimitMinutes).toBe(0);
    expect(JSON.parse(readFileSync(getConfigPath(), "utf-8")).requestTimeLimitMinutes).toBe(0);
    // A runtime value that fails its schema is dropped and keeps the old value.
    await post({ requestTimeLimitMinutes: -5 });
    expect(getRuntimeConfig().requestTimeLimitMinutes).toBe(0);
  });

  it("persists, broadcasts, and invalidates browser state on a mode change", async () => {
    routeMocks.broadcastAll.mockClear();
    routeMocks.closeAllBrowsers.mockClear();
    const config = loadConfig();
    config.browserMode = "isolated";
    setRuntimeConfig(config);
    const ctx = { config, dataDir: suiteLaxDir } as unknown as Parameters<typeof handlePreferencesRoutes>[4];
    const req = makeReq({ browserMode: "continuity" }, config.authToken);
    const res = makeRes();

    await handlePreferencesRoutes(
      "POST",
      new URL("http://127.0.0.1/api/settings"),
      req as unknown as Parameters<typeof handlePreferencesRoutes>[2],
      res as unknown as Parameters<typeof handlePreferencesRoutes>[3],
      ctx,
      "operator",
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(readFileSync(getConfigPath(), "utf-8")).browserMode).toBe("continuity");
    expect(routeMocks.closeAllBrowsers).toHaveBeenCalledOnce();
    expect(routeMocks.broadcastAll).toHaveBeenCalledWith({
      type: "settings_changed",
      settings: { browserMode: "continuity" },
    });
  });

  it("protects skill review and broadcasts an authenticated change", async () => {
    routeMocks.broadcastAll.mockClear();
    const config = loadConfig();
    config.authToken = "operator-token";
    config.skillReviewEnabled = false;
    setRuntimeConfig(config);
    const ctx = { config, dataDir: suiteLaxDir } as unknown as Parameters<typeof handlePreferencesRoutes>[4];

    const deniedRes = makeRes();
    await handlePreferencesRoutes(
      "POST",
      new URL("http://127.0.0.1/api/settings"),
      makeReq({ skillReviewEnabled: true }) as unknown as Parameters<typeof handlePreferencesRoutes>[2],
      deniedRes as unknown as Parameters<typeof handlePreferencesRoutes>[3],
      ctx,
      "operator",
    );
    expect(deniedRes.statusCode).toBe(403);
    expect(getRuntimeConfig().skillReviewEnabled).toBe(false);

    const allowedRes = makeRes();
    await handlePreferencesRoutes(
      "POST",
      new URL("http://127.0.0.1/api/settings"),
      makeReq({ skillReviewEnabled: true }, config.authToken) as unknown as Parameters<typeof handlePreferencesRoutes>[2],
      allowedRes as unknown as Parameters<typeof handlePreferencesRoutes>[3],
      ctx,
      "operator",
    );
    expect(allowedRes.statusCode).toBe(200);
    expect(getRuntimeConfig().skillReviewEnabled).toBe(true);
    expect(routeMocks.broadcastAll).toHaveBeenCalledWith({
      type: "settings_changed",
      settings: { skillReviewEnabled: true },
    });
  });
});
