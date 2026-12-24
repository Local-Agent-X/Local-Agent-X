import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePreferencesRoutes } from "./preferences.js";
import { broadcastAll } from "../../chat-ws/index.js";
import { reloadSettings, saveSettings } from "../../settings.js";
import { listTombstonedPinNames, pinTombstonePaths } from "../../sync/pin-tombstones.js";

vi.mock("../../chat-ws/index.js", () => ({ broadcastAll: vi.fn(() => 0) }));

// The sidebar's pins, driven through the settings route handler. saveSettings
// keeps the object it is given, and pinning pushes into the stored array, so
// what a test expects is always built apart from what it stored.

type Args = Parameters<typeof handlePreferencesRoutes>;

describe("/api/sidebar/pins", () => {
  let dataDir = "";
  let savedDataDir: string | undefined;
  const notifyChange = vi.fn();

  async function call(method: string, path: string, body?: string | Record<string, unknown>) {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const req = Readable.from(raw ? [Buffer.from(raw)] : []) as Readable & { headers: Record<string, string> };
    req.headers = {};
    const res = {
      statusCode: 0,
      body: "",
      writeHead(status: number) { res.statusCode = status; return res; },
      end(chunk?: string) { if (chunk) res.body = chunk; return res; },
    };
    const ctx = { config: { workspace: join(dataDir, "workspace") }, dataDir, agentSync: { notifyChange } } as unknown as Args[4];
    const handled = await handlePreferencesRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
    return { handled, status: res.statusCode, body: res.body ? JSON.parse(res.body) as Record<string, unknown> : null };
  }

  const pin = (name: string, url = "https://example.com/") => ({ name, icon: "X", url });
  const tenPins = () => Array.from({ length: 10 }, (_, i) => pin(`p${i}`));
  const tombstoned = () => [...listTombstonedPinNames(pinTombstonePaths(dataDir, join(dataDir, "sync-repo")))];
  /** What settings.json holds, not the cached object the handler works on. */
  const storedPins = () => reloadSettings().sidebarPins;

  beforeAll(() => {
    savedDataDir = process.env.LAX_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), "prefs-pins-"));
    process.env.LAX_DATA_DIR = dataDir;
    const app = join(dataDir, "workspace", "apps", "sample-todo-app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "index.html"), "<html></html>");
  });
  afterAll(() => {
    if (savedDataDir === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = savedDataDir;
    reloadSettings();
    rmSync(dataDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    saveSettings({});
    notifyChange.mockClear();
    vi.mocked(broadcastAll).mockClear();
  });

  it("pins, lists and unpins, telling sync and the open tabs each time", async () => {
    expect((await call("GET", "/api/sidebar/pins")).body).toEqual({ pins: [] });

    const added = await call("POST", "/api/sidebar/pins", { name: "My Todo", url: "/apps/sample-todo-app/" });
    const expected = [{ name: "My Todo", icon: "📌", url: "/apps/sample-todo-app/" }];
    expect(added).toEqual({ handled: true, status: 200, body: { ok: true, pins: expected } });
    expect(storedPins()).toEqual(expected);
    expect(notifyChange).toHaveBeenLastCalledWith("pin-add:My Todo");
    expect(broadcastAll).toHaveBeenLastCalledWith({ type: "sidebar_pins_changed", pins: expected });
    expect((await call("GET", "/api/sidebar/pins")).body).toEqual({ pins: expected });

    const removed = await call("DELETE", "/api/sidebar/pins/My%20Todo");
    expect(removed).toEqual({ handled: true, status: 200, body: { ok: true, pins: [] } });
    expect(storedPins()).toEqual([]);
    expect(notifyChange).toHaveBeenLastCalledWith("pin-remove:My Todo");
    expect(broadcastAll).toHaveBeenLastCalledWith({ type: "sidebar_pins_changed", pins: [] });
  });

  it("leaves a tombstone on unpin and clears it on re-pin", async () => {
    await call("POST", "/api/sidebar/pins", pin("Sample"));
    await call("DELETE", "/api/sidebar/pins/Sample");
    expect(tombstoned()).toContain("Sample");
    await call("POST", "/api/sidebar/pins", pin("Sample"));
    expect(tombstoned()).not.toContain("Sample");
  });

  it("refuses bad JSON, a missing name or url, and an empty pin name", async () => {
    expect(await call("POST", "/api/sidebar/pins", "{nope")).toEqual({ handled: true, status: 400, body: { error: "Invalid JSON" } });
    expect(await call("POST", "/api/sidebar/pins", { name: "A" })).toEqual({ handled: true, status: 400, body: { error: "name and url required" } });
    expect(await call("DELETE", "/api/sidebar/pins/")).toEqual({ handled: true, status: 400, body: { error: "pin name required" } });
  });

  it("refuses an app url with no such app and hints at the real one", async () => {
    const near = await call("POST", "/api/sidebar/pins", pin("A", "/apps/sample-todo/"));
    expect(near).toEqual({ handled: true, status: 400, body: { error: "No workspace app found for url /apps/sample-todo/. Did you mean: /apps/sample-todo-app/?" } });
    const far = await call("POST", "/api/sidebar/pins", pin("A", "/apps/calendar"));
    expect(far).toEqual({ handled: true, status: 400, body: { error: "No workspace app found for url /apps/calendar. Available apps: /apps/sample-todo-app/" } });
    expect(storedPins()).toBeUndefined();
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("refuses an eleventh pin", async () => {
    saveSettings({ sidebarPins: tenPins() });
    expect(await call("POST", "/api/sidebar/pins", pin("p10"))).toEqual({ handled: true, status: 400, body: { error: "Maximum 10 pinned apps. Unpin one first." } });
    expect(storedPins()).toEqual(tenPins());
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("keeps the first pin when a name is pinned again, even with ten pinned", async () => {
    saveSettings({ sidebarPins: tenPins() });
    const again = await call("POST", "/api/sidebar/pins", pin("p3", "https://example.com/other"));
    expect(again).toEqual({ handled: true, status: 200, body: { ok: true, pins: tenPins() } });
    expect(storedPins()).toEqual(tenPins());
  });

  it("passes on a path it does not own", async () => {
    expect(await call("GET", "/api/not-a-preference")).toEqual({ handled: false, status: 0, body: null });
  });
});
