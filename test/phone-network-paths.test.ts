/**
 * No request a paired phone may send makes this computer look at an address on
 * another machine. Asking Windows for `\\server\share` signs this computer in to
 * whatever server the path names, and the calls wait on that server, so a refusal
 * that comes after a file call is too late. Every file call the server's code makes
 * is recorded here; one that names the other machine fails the test (and never
 * leaves it: it answers "no such file").
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectStore } from "../src/agent-store/index.js";
import type { ServerContext } from "../src/server-context.js";
import type { LAXConfig } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const disk = vi.hoisted(() => {
  const asked: string[] = [];
  const names = (arg: unknown): boolean => typeof arg === "string" && /evil/i.test(arg);
  const missing = () => Object.assign(new Error("ENOENT: recorded, never asked"), { code: "ENOENT" });
  /** `fs` with every function recording a path on the other machine instead of asking for it. */
  const recorded = <T extends object>(fs: T): T => {
    const out: Record<string, unknown> = { ...fs };
    for (const [key, value] of Object.entries(fs)) {
      if (typeof value !== "function" || /^[A-Z]/.test(key)) continue;
      const watch = (fn: (...a: unknown[]) => unknown, label: string) => (...args: unknown[]) => {
        if (!args.some(names)) return fn(...args);
        asked.push(`${label} ${String(args.find(names))}`);
        if (key === "existsSync") return false;
        throw missing();
      };
      out[key] = Object.assign(watch(value as never, key), "native" in value ? { native: watch((value as { native: never }).native, `${key}.native`) } : {});
    }
    return out as T;
  };
  return { asked, recorded };
});
vi.mock("node:fs", async (original) => {
  const fs = disk.recorded(await original<typeof import("node:fs")>());
  return { ...fs, default: fs };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = disk.recorded(await original<typeof import("node:fs/promises")>());
  return { ...fs, default: fs };
});
vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));

const { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
const { getRuntimeConfig, setRuntimeConfig } = await import("../src/config.js");
const { reloadSettings, saveSettings } = await import("../src/settings.js");
const { handleProjectRoutes } = await import("../src/routes/agents/projects.js");
const { handleWorkspaceFilesRoutes } = await import("../src/routes/workspace-files.js");
const { handleAppFileReadRoute } = await import("../src/routes/apps-files.js");
const { serveAgentFile, serveProtectedAssets } = await import("../src/server/static-assets.js");
const { signAgentFilePath } = await import("../src/server/agent-file-links.js");
const { parseHelpers } = await import("../src/agents/personal-helpers.js");
const { parseTriggers } = await import("../src/agents/job-trigger-parse.js");
const { confineToDir } = await import("../src/security/layer/index.js");

/** Another machine, in each spelling Windows takes for one, and its device names. */
const ELSEWHERE = [
  "\\\\evil\\share\\x.png", "//evil/share/x.png", "\\/evil\\share/x.png", "/\\evil/share\\x.png",
  "\\\\?\\UNC\\evil\\share\\x.png", "//?/UNC/evil/share/x.png", "\\\\.\\UNC\\evil\\share\\x.png", "\\\\.\\pipe\\evil.png",
];

let root: string;
let workspace: string;
let saved: LAXConfig;
let config: LAXConfig;

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-network-paths-")));
  workspace = join(root, "workspace");
  mkdirSync(join(workspace, "apps", "shop"), { recursive: true });
  writeFileSync(join(workspace, "apps", "shop", "a.png"), "a");
  vi.stubEnv("LAX_DATA_DIR", join(root, ".lax"));
  mkdirSync(join(root, ".lax"));
  saved = getRuntimeConfig();
  config = { ...saved, workspace, authToken: "operator-token" };
  setRuntimeConfig(config);
  reloadSettings();
  saveSettings({ phoneFolderBrowsing: "computer" });
});
beforeEach(() => { disk.asked.length = 0; });
afterAll(() => {
  vi.unstubAllEnvs();
  setRuntimeConfig(saved);
  reloadSettings();
  rmSync(root, { recursive: true, force: true });
});

const request = () => ({ headers: { authorization: "Bearer operator-token" } }) as unknown as IncomingMessage;
const url = (path: string) => new URL(`http://127.0.0.1${path}`);
const store = { list: () => [], findByName: () => undefined, create: () => { throw new Error("nothing may be added"); } } as unknown as ProjectStore;

async function projects(method: "GET" | "POST", path: string, body: unknown = {}): Promise<number | null> {
  const cap = mockResponse();
  await handleProjectRoutes(method, url(path), mockJsonRequest(body), cap.res, { projectStore: store } as unknown as ServerContext, "operator");
  return cap.status;
}
/** The status a synchronous file route answers with. */
function served(serve: (res: ServerResponse, json: (status: number) => void) => boolean): number | null {
  const cap = mockResponse();
  let status: number | null = null;
  expect(serve(cap.res, (s) => { status = s; })).toBe(true);
  return status ?? cap.status;
}

/** Each phone route that takes a path, and what it answers a path it refuses. */
const ROUTES: Array<{ name: string; refusal: number; ask: (path: string) => Promise<number | null> | number | null }> = [
  { name: "POST /api/code-folders", refusal: 400, ask: (p) => projects("POST", "/api/code-folders", { workspace: p }) },
  { name: "POST /api/code-folders/new", refusal: 404, ask: (p) => projects("POST", "/api/code-folders/new", { parent: p, name: "new" }) },
  { name: "GET /api/code-folders/browse", refusal: 404, ask: (p) => projects("GET", `/api/code-folders/browse?path=${encodeURIComponent(p)}`) },
  {
    name: "GET /api/workspace/browse", refusal: 404,
    ask: async (p) => {
      let status: number | null = null;
      await handleWorkspaceFilesRoutes("GET", url(`/api/workspace/browse?dir=${encodeURIComponent(p)}`), request(), mockResponse().res, (s) => { status = s; }, workspace);
      return status;
    },
  },
  { name: "GET /local-files/", refusal: 403, ask: (p) => served((res) => serveProtectedAssets("GET", url(`/local-files/${encodeURIComponent(p)}`), request(), res, config, join(root, ".lax"))) },
  { name: "GET /files/", refusal: 403, ask: (p) => served((res) => serveAgentFile("GET", url(`/files/${encodeURIComponent(p)}?sig=${signAgentFilePath("operator-token", p)}`), request(), res, config)) },
  { name: "GET /api/apps/<id>/files/", refusal: 403, ask: (p) => served((res, json) => handleAppFileReadRoute("GET", `/api/apps/shop/files/${encodeURIComponent(p)}`, request(), res, json, workspace)) },
];

describe.runIf(process.platform === "win32")("a path on another machine", () => {
  it.each(ROUTES)("$name refuses it without asking for it", async ({ ask, refusal }) => {
    for (const path of ELSEWHERE) {
      expect(await ask(path), path).toBe(refusal);
      expect(disk.asked, path).toEqual([]);
    }
  });

  // These two take the rest of the address as written, so its slashes alone spell it.
  it.each(["images", "videos"])("GET /%s/ refuses it without asking for it", (folder) => {
    expect(served((res) => serveProtectedAssets("GET", url(`/${folder}///evil/share/x.png`), request(), res, config, join(root, ".lax")))).toBe(403);
    expect(disk.asked).toEqual([]);
  });

  // What PATCH /api/personal-agents/<id> takes: the script is read when it is saved, the folder on every look.
  it("is refused as an agent's helper script and as a folder its job watches", () => {
    for (const path of ELSEWHERE) {
      const script = path.replace(/png$/, "js");
      expect(() => parseHelpers([{ name: "calendar", description: "reads it", path: script }]), script).toThrow("on this computer");
      expect(() => parseTriggers([{ kind: "folder", path }]), path).toThrow("on this computer");
      expect(disk.asked, path).toEqual([]);
    }
  });

  it("is recorded when code does ask for it", () => {
    expect(existsSync("\\\\evil\\share")).toBe(false);
    expect(() => realpathSync.native("//evil/share")).toThrow("never asked");
    expect(disk.asked).toEqual(["existsSync \\\\evil\\share", "realpathSync.native //evil/share"]);
  });
});

describe("a path the listing would never show", () => {
  const climbing = ["../evil", "../../evil/x", "apps/../../evil", "apps/../evil", ...(process.platform === "win32" ? ["C:evil", "Q:evil", "..\\evil", "apps\\..\\..\\evil"] : [])];
  // How long a refusal takes would say whether the thing it names is there.
  it("is refused as a new folder's parent without a look at whether it is there", async () => {
    for (const parent of [...climbing, ".evil", "apps/.evil/x", "apps/node_modules/evil"]) {
      expect(await projects("POST", "/api/code-folders/new", { parent, name: "new" }), parent).toBe(404);
      expect(disk.asked, parent).toEqual([]);
    }
  });

  it("is refused without a look by every route that keeps a path in a folder", () => {
    for (const path of climbing.filter((p) => p !== "apps/../evil" && p !== "C:evil")) {
      expect(confineToDir(workspace, path), path).toBeNull();
      expect(disk.asked, path).toEqual([]);
    }
  });
});

describe("a path on this computer", () => {
  it("is still served and added, in either slash", async () => {
    const forward = join(workspace, "apps", "shop").replace(/\\/g, "/");
    expect(served((res) => serveProtectedAssets("GET", url(`/local-files/${encodeURIComponent(`${forward}/a.png`)}`), request(), res, config, join(root, ".lax")))).toBe(200);
    expect(await projects("GET", `/api/code-folders/browse?path=${encodeURIComponent(join(workspace, "apps"))}`)).toBe(200);
    expect(confineToDir(workspace, `${forward}/a.png`)).toBe(join(workspace, "apps", "shop", "a.png"));
    expect(confineToDir(workspace, "apps/shop/a.png")).toBe(join(workspace, "apps", "shop", "a.png"));
  });
});
