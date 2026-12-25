// @vitest-environment happy-dom
// Settings → Server: a workspace folder the server does not take is never
// reported as applied. Runs the real page script against a stand-in for
// GET/POST /api/settings; the last describe runs it against the real route.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { loadConfig, setRuntimeConfig, getRuntimeConfig, getConfigPath } from "../src/config.js";
import { handlePreferencesRoutes } from "../src/routes/settings/preferences.js";
import { reloadSettings } from "../src/settings.js";

vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: vi.fn(() => 0) }));

const SOURCE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js/settings-save-load.js"), "utf8");
const A = "C:\\work\\a";
const B = "C:\\work\\b";
const HOME = "C:\\Users\\me";
const Z = "C:\\work\\notes.txt";
const REASON = "it contains the home folder";

type Body = Record<string, unknown>;
type Send = (method: string, body?: Body) => Promise<Body>;

/** The route's workspace handling: `onDisk` is config.json, `running` the value
 *  read at boot. A POST with a runtime field rewrites the file from the running
 *  config before the workspace is persisted (saveConfig in settings-apply.ts). */
function stubServer() {
  const server = {
    running: A, onDisk: A, port: 7007,
    notUsable: new Set([Z]),
    failWith: null as string | null, down: false, getFails: false,
    posts: [] as Body[],
    restart() { server.running = server.onDisk; },
    send: (async (method, body) => {
      if (server.down) throw new Error("network down");
      if (method === "GET") {
        if (server.getFails) throw new Error("network down");
        return { workspace: server.onDisk, port: server.port };
      }
      server.posts.push(body!);
      if (server.failWith) return { error: server.failWith };
      if ("maxIterations" in body!) server.onDisk = server.running;
      if (body!.port) server.port = Number(body!.port);
      const ws = body!.workspace as string | undefined;
      if (ws === HOME) return { ok: true, workspaceRefused: REASON };
      if (ws && !server.notUsable.has(ws)) server.onDisk = ws;
      return { ok: true };
    }) as Send,
  };
  return server;
}

let alerts: string[] = [];
let syncSaves = 0;
let confirmAnswer = true;
const asked = vi.fn();
const restartServer = vi.fn();
let picks: string | null = null;

const page = () => window as unknown as {
  saveSettings(): Promise<void>; pickWorkspaceFolder(): Promise<void>; onPortFieldChange(): void;
};
const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const box = () => input("cfg-workspace");

async function browse(folder: string) { picks = folder; await page().pickWorkspaceFolder(); }
async function save(folder: string) { box().value = folder; await page().saveSettings(); }

function openPage(send: Send, loaded: string) {
  document.body.innerHTML = `
    <input id="cfg-port" value="7007"><input id="cfg-workspace"><input id="cfg-provider" value="anthropic">
    <input id="cfg-model" value="m"><span id="save-status"></span>`;
  box().value = loaded;
  box().dataset.loaded = loaded;
  input("cfg-port").dataset.loaded = "7007";
  alerts = []; syncSaves = 0; confirmAnswer = true; picks = null;
  asked.mockClear(); restartServer.mockClear();
  localStorage.clear();
  const g = window as unknown as Record<string, unknown>;
  g.alert = (m: string) => { alerts.push(m); };
  g.apiPost = (_path: string, body: Body) => send("POST", body);
  g.apiFetch = async () => { const body = await send("GET"); return { ok: true, json: async () => body }; };
  g.saveSyncConfig = async () => { syncSaves++; };
  g.PROVIDER_KEY_CONFIG = {};
  g.desktop = {
    isDesktop: true,
    selectFolder: async () => picks,
    confirm: async (q: unknown) => { asked(q); return confirmAnswer; },
    restartServer,
  };
  new Function("location", `${SOURCE}\nObject.assign(window, { saveSettings, pickWorkspaceFolder, onPortFieldChange });`)({ port: "7007" });
}

let server: ReturnType<typeof stubServer>;
beforeEach(() => { server = stubServer(); openPage(server.send, A); });
afterEach(() => { delete (window as unknown as Record<string, unknown>).desktop; });

const said = () => alerts.join("\n");
const saveStatus = () => document.getElementById("save-status")!.textContent;

describe("Browse to a new workspace", () => {
  it("refused: no restart, the box shows the folder in use, the reason is shown", async () => {
    await browse(HOME);
    expect(restartServer).not.toHaveBeenCalled();
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
    expect(said()).toContain(REASON);
    expect(said()).toContain("Pick another folder");
  });

  it("dropped without a reason: no restart, the box is put back, says it could not be used", async () => {
    await browse(Z);
    expect(restartServer).not.toHaveBeenCalled();
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
    expect(said()).toContain(`${Z} could not be used`);
    expect(said()).toContain("Pick another folder");
  });

  it("accepted: restarts and says nothing", async () => {
    await browse(B);
    expect(restartServer).toHaveBeenCalledTimes(1);
    expect(box().value).toBe(B);
    expect(box().dataset.loaded).toBe(B);
    expect(alerts).toEqual([]);
  });

  it("accepted without an in-place restart: says to relaunch", async () => {
    delete (window as unknown as { desktop: { restartServer?: unknown } }).desktop.restartServer;
    await browse(B);
    expect(alerts).toEqual(["Saved. Quit and relaunch Local Agent X to apply the new workspace location."]);
  });

  it("an error reply or a failed request: not applied, with the reason", async () => {
    server.failWith = "Forbidden here";
    await browse(B);
    expect(said()).toContain("Failed to save the new workspace location");
    expect(said()).toContain("Forbidden here");
    server.failWith = null; server.down = true; alerts = [];
    await browse(B);
    expect(said()).toContain("network down");
    expect(restartServer).not.toHaveBeenCalled();
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
  });

  it("the saved folder cannot be read back: no restart and no claim either way", async () => {
    server.getFails = true;
    await browse(B);
    expect(restartServer).not.toHaveBeenCalled();
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
    expect(said()).toContain("Could not check");
    expect(said()).toContain("network down");
  });
});

describe("a new port", () => {
  const changePort = (port: string) => { input("cfg-port").value = port; page().onPortFieldChange(); };

  it("accepted: restarts as before", async () => {
    changePort("7010");
    await vi.waitFor(() => expect(restartServer).toHaveBeenCalledTimes(1));
    expect(server.posts).toEqual([{ port: 7010 }]);
    expect(input("cfg-port").dataset.loaded).toBe("7010");
    expect(alerts).toEqual([]);
  });

  it("error reply: not applied", async () => {
    server.failWith = "Forbidden here";
    changePort("7010");
    await vi.waitFor(() => expect(alerts).toHaveLength(1));
    expect(said()).toContain("Forbidden here");
    expect(restartServer).not.toHaveBeenCalled();
    expect(input("cfg-port").value).toBe("7007");
    expect(input("cfg-port").dataset.loaded).toBe("7007");
  });
});

describe("SAVE with a new workspace", () => {
  it("refused: the reason, no move message, and the other settings are reported saved", async () => {
    await save(HOME);
    expect(said()).not.toContain("your existing files move");
    expect(said()).toContain(REASON);
    expect(said()).toContain("other settings were saved");
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
    expect(saveStatus()).toBe("Saved");
    expect(syncSaves).toBe(1);
  });

  it("dropped without a reason: no move message, says it was not changed", async () => {
    await save(Z);
    expect(said()).not.toContain("your existing files move");
    expect(said()).toContain(`${Z} could not be used`);
    expect(said()).toContain("workspace was not changed");
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
    expect(saveStatus()).toBe("Saved");
  });

  it("accepted: the move message, and a later refusal restores this folder", async () => {
    await save(B);
    expect(alerts).toEqual([`Workspace changed to ${B}. Quit and relaunch Local Agent X — your existing files move to the new location on restart.`]);
    await browse(HOME);
    expect(box().value).toBe(B);
    server.restart();
    await save(HOME);
    expect(box().value).toBe(B);
    expect(box().dataset.loaded).toBe(B);
  });

  it("the box shows what the server will use, also when a refused SAVE undid a pending change", async () => {
    await save(B);
    await save(HOME);
    expect(server.onDisk).toBe(A);
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
  });

  it("unchanged: saves with no message", async () => {
    await save(A);
    expect(alerts).toEqual([]);
    expect(saveStatus()).toBe("Saved");
  });

  it("an error reply or a failed request: says not saved and stops", async () => {
    input("cfg-port").value = "7010";
    server.failWith = "Forbidden here";
    await save(B);
    expect(alerts).toHaveLength(1);
    expect(said()).toContain("not saved");
    expect(said()).toContain("Forbidden here");
    server.failWith = null; server.down = true;
    await save(B);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("network down");
    expect(box().value).toBe(A);
    expect(box().dataset.loaded).toBe(A);
    expect(saveStatus()).toBe("");
    expect(syncSaves).toBe(0);
  });
});

describe("after a SAVE whose folder was dropped", () => {
  beforeEach(async () => { await save(Z); alerts = []; });

  it("a refused save restores the saved folder, not the dropped one", async () => {
    await save(HOME);
    expect(box().value).toBe(A);
  });

  it("Browse then Cancel restores the saved folder", async () => {
    confirmAnswer = false;
    await browse(B);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(box().value).toBe(A);
    expect(server.onDisk).toBe(A);
  });

  it("Browse to it once it can be created asks, saves and restarts", async () => {
    server.notUsable.clear();
    await browse(Z);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(server.onDisk).toBe(Z);
    expect(restartServer).toHaveBeenCalledTimes(1);
  });

  it("SAVE of it once it can be created says the files move", async () => {
    server.notUsable.clear();
    await save(Z);
    expect(said()).toContain(`Workspace changed to ${Z}`);
    expect(said()).toContain("your existing files move");
  });
});

// The page tells an accepted folder from a dropped one by what GET reports
// after the POST, so the route has to report the pending value from config.json.
describe("against the real settings route", () => {
  const TOKEN = "operator-token-for-this-suite";
  const saved: Record<string, string | undefined> = {};
  let dataDir = "";
  const start = () => join(dataDir, "start");
  const onDisk = () => JSON.parse(readFileSync(getConfigPath(), "utf-8")).workspace as string;

  const viaRoute: Send = async (method, body) => {
    type Args = Parameters<typeof handlePreferencesRoutes>;
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { headers: { authorization: `Bearer ${TOKEN}` } });
    let sent = "";
    const res = { writeHead() { return res; }, end(chunk?: string) { sent = chunk ?? ""; return res; } };
    const ctx = { config: getRuntimeConfig(), dataDir } as unknown as Args[4];
    await handlePreferencesRoutes(method, new URL("http://127.0.0.1/api/settings"), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
    return JSON.parse(sent) as Body;
  };

  beforeAll(() => {
    for (const key of ["LAX_DATA_DIR", "LAX_WORKSPACE", "LAX_DOCUMENTS_DIR"]) { saved[key] = process.env[key]; delete process.env[key]; }
    dataDir = mkdtempSync(join(tmpdir(), "ws-refused-"));
    process.env.LAX_DATA_DIR = dataDir;
    // Outside <cwd>/workspace, so loading the config must not link that folder.
    process.env.LAX_LOCAL_MODEL_QUALIFICATION_BOOT = "1";
  });
  afterAll(() => {
    delete process.env.LAX_LOCAL_MODEL_QUALIFICATION_BOOT;
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dataDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ workspace: start(), authToken: TOKEN }));
    writeFileSync(join(dataDir, "a-file"), "x");
    reloadSettings();
    setRuntimeConfig(loadConfig());
    openPage(viaRoute, start());
  });

  it.each([["Browse", browse], ["SAVE", save]])("%s: takes a folder, not a file or the home folder", async (_how, choose) => {
    await choose(join(dataDir, "a-file"));
    expect(said()).toContain("could not be used");
    await choose(homedir());
    expect(said()).toContain("contains the home folder");
    expect(box().value).toBe(start());
    expect(onDisk()).toBe(start());
    expect(restartServer).not.toHaveBeenCalled();

    const next = join(dataDir, "next");
    await choose(next);
    expect(existsSync(next)).toBe(true);
    expect(onDisk()).toBe(next);
    expect(box().dataset.loaded).toBe(next);
  });
});
