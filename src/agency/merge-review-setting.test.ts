// "Review workers' code" (agency/merge-review.ts): on by default, the owner's
// to turn off (an agent cannot), saved and broadcast by the settings route,
// drawn on Settings → Security → Autonomy, and redrawn when another tab
// changes it (frames.test.ts holds the handler keys against the broadcast keys).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BROADCAST_KEYS, FLIPPABLE_SETTINGS, PROTECTED_SETTINGS } from "../settings-schema.js";
import { reloadSettings, settingsPath } from "../settings.js";
import { loadConfig, setRuntimeConfig } from "../config.js";
import { configSchema } from "../config-schema.js";
import type { LAXConfig } from "../types.js";
import { handlePreferencesRoutes } from "../routes/settings/preferences.js";

const routeMocks = vi.hoisted(() => ({ broadcastAll: vi.fn(() => 1) }));
vi.mock("../chat-ws/index.js", () => ({ broadcastAll: routeMocks.broadcastAll }));

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf-8");

describe("the declaration", () => {
  it("is the owner's (protected), broadcast, a boolean, and on when unset", () => {
    const setting = FLIPPABLE_SETTINGS.find((entry) => entry.field === "workerCodeReview");
    expect(setting).toMatchObject({ owner: "protected", broadcast: true, runtime: true });
    expect(setting?.validate.safeParse(false).success).toBe(true);
    expect(setting?.validate.safeParse("off").success).toBe(false);
    expect(PROTECTED_SETTINGS.has("workerCodeReview")).toBe(true);
    expect(BROADCAST_KEYS.has("workerCodeReview")).toBe(true);
    expect(configSchema.shape.workerCodeReview.parse(undefined)).toBe(true);
  });
});

describe("the settings route", () => {
  let dir = "";
  let savedLaxDir: string | undefined;
  let savedRuntime: LAXConfig | undefined;
  beforeAll(() => {
    savedLaxDir = process.env.LAX_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "lax-worker-review-setting-"));
    process.env.LAX_DATA_DIR = dir;
    try { savedRuntime = loadConfig(); } catch { savedRuntime = undefined; }
    writeFileSync(settingsPath(), JSON.stringify({ provider: "local" }));
    reloadSettings();
  });
  afterAll(() => {
    if (savedRuntime) setRuntimeConfig(savedRuntime);
    if (savedLaxDir === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = savedLaxDir;
    reloadSettings();
    rmSync(dir, { recursive: true, force: true });
  });

  it("saves the owner's switch and broadcasts it as settings_changed", async () => {
    const req = Readable.from([Buffer.from(JSON.stringify({ workerCodeReview: false }))]) as Readable & { headers: Record<string, string> };
    req.headers = { authorization: "Bearer operator-token" };
    const res = { statusCode: 0, body: "", writeHead(s: number) { res.statusCode = s; return res; }, end(c?: string) { if (c) res.body = c; return res; } };
    const config = loadConfig();
    config.authToken = "operator-token";
    setRuntimeConfig(config);
    await handlePreferencesRoutes(
      "POST", new URL("http://127.0.0.1/api/settings"),
      req as unknown as Parameters<typeof handlePreferencesRoutes>[2],
      res as unknown as Parameters<typeof handlePreferencesRoutes>[3],
      { config, dataDir: dir } as unknown as Parameters<typeof handlePreferencesRoutes>[4],
      "operator",
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(readFileSync(settingsPath(), "utf-8")).workerCodeReview).toBe(false);
    expect(routeMocks.broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { workerCodeReview: false } });
  });
});

describe("Settings → Security → Autonomy", () => {
  it("has the switch, painted on by default and redrawn on another tab's change", () => {
    const html = read("public", "app.html");
    const tab = html.slice(html.indexOf('id="stab-security"'));
    const autonomy = tab.slice(tab.indexOf('<div class="section-title">Autonomy</div>'));
    expect(autonomy).toContain(`<div id="tp-toggle-worker-code-review" class="toggle" onclick="toolPolicyToggle('workerCodeReview', this)">`);
    expect(autonomy.indexOf("tp-toggle-worker-code-review")).toBeLessThan(autonomy.indexOf('<div class="section-title">', 10));
    expect(read("public", "js", "settings-tool-policy.js")).toContain("setToolPolicyToggle('tp-toggle-worker-code-review', s.workerCodeReview !== false)");
    expect(read("public", "js", "chat-ws-handler-misc.js")).toMatch(/TOOL_POLICY_CARD_FIELDS = \[[^\]]*'workerCodeReview'/);
  });
});
