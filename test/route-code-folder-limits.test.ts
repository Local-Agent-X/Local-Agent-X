/**
 * What a paired phone's folder picker costs this computer: a drive that does not
 * answer, a folder of fifty thousand, thousands of code folders. Every file call of
 * the server shares a few threads and one event loop, so each of these is bounded.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, ProjectStore } from "../src/agent-store/index.js";
import type { LAXConfig } from "../src/types.js";
import { getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { reloadSettings, saveSettings } from "../src/settings.js";

const disk = vi.hoisted(() => ({
  asked: [] as string[],
  /** Answers for a path in place of the disk, when set and it returns one. */
  realpath: undefined as ((path: string) => Promise<string> | undefined) | undefined,
  /** The names a folder holds in place of the disk's, when set. */
  names: undefined as (() => Iterable<{ name: string; dir: boolean }>) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const realpath = (path: string) => { disk.asked.push(path); return disk.realpath?.(path) ?? fs.realpath(path); };
  const opendir = async (path: string, options: object) => {
    if (!disk.names) return fs.opendir(path, options);
    const names = disk.names();
    return (async function* () { for (const { name, dir } of names) yield { name, isDirectory: () => dir }; })();
  };
  return { ...fs, realpath, opendir, default: { ...fs, realpath, opendir } };
});

const { browseCodeFolders } = await import("../src/routes/agents/code-folder-browse.js");
const { machine } = await import("../src/routes/agents/code-folder-places.js");
const { realLocation } = await import("../src/routes/agents/folder-reach.js");

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-code-folder-limits-")));
const workspace = join(base, "workspace");
let savedConfig: LAXConfig;
let projects: Project[] = [];
const store = { list: () => projects } as unknown as ProjectStore;

beforeAll(() => {
  mkdirSync(workspace);
  mkdirSync(join(base, "home", ".lax"), { recursive: true });
  vi.stubEnv("HOME", join(base, "home"));
  vi.stubEnv("USERPROFILE", join(base, "home"));
  vi.stubEnv("LAX_DATA_DIR", join(base, "home", ".lax"));
  savedConfig = getRuntimeConfig();
  setRuntimeConfig({ ...savedConfig, workspace });
  reloadSettings();
  saveSettings({ phoneFolderBrowsing: "computer" });
});
beforeEach(() => {
  vi.spyOn(machine, "home").mockReturnValue(join(base, "home"));
  vi.spyOn(machine, "drives").mockResolvedValue([]);
  disk.asked.length = 0;
  projects = [];
});
afterEach(() => {
  disk.realpath = undefined;
  disk.names = undefined;
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.unstubAllEnvs();
  setRuntimeConfig(savedConfig);
  reloadSettings();
  rmSync(base, { recursive: true, force: true });
});

describe("a drive that does not answer", () => {
  // The question is held by drive on Windows and by path elsewhere.
  const onDeadDrive = (i: number) => (process.platform === "win32" ? `Q:\\folder ${i}` : "/dead/folder");
  /** The dead drive, until the test lets it answer (always "gone"). */
  function deadDrive(): () => Promise<void> {
    const waiting: Array<() => void> = [];
    let back = false;
    const gone = () => Promise.reject<string>(new Error("gone"));
    disk.realpath = (path) => {
      if (!/^(Q:|\/dead)/.test(path)) return undefined;
      return back ? gone() : new Promise<string>((_, reject) => waiting.push(() => reject(new Error("gone"))));
    };
    return async () => { back = true; for (const answer of waiting) answer(); await new Promise((done) => setTimeout(done, 10)); };
  }

  it("is asked once however many ask, each gets no for an answer in time, and it is asked again once it has answered", async () => {
    const answer = deadDrive();
    const started = Date.now();
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => realLocation(onDeadDrive(i))));
    const took = Date.now() - started;
    expect(answers).toEqual(Array(20).fill(null));
    expect(disk.asked).toHaveLength(1);
    expect(took).toBeGreaterThan(1000);
    expect(took).toBeLessThan(4000);

    const again = Date.now();
    expect(await realLocation(onDeadDrive(99))).toBeNull();
    expect(Date.now() - again).toBeLessThan(500);
    expect(disk.asked).toHaveLength(1);

    await answer();
    expect(await realLocation(onDeadDrive(99))).toBeNull();
    expect(disk.asked).toHaveLength(2);
  }, 10_000);

  it("holds up no other drive", async () => {
    const answer = deadDrive();
    const dead = realLocation(onDeadDrive(0));
    expect(await realLocation(workspace)).toBe(workspace);
    await answer();
    await dead;
  });

  it("gives askers of different folders of a working drive each their own answer", async () => {
    const folders = Array.from({ length: 10 }, (_, i) => join(base, `f${i}`));
    for (const folder of folders) mkdirSync(folder);
    expect(await Promise.all(folders.map(realLocation))).toEqual(folders);
  });
});

describe("a very big folder", () => {
  /** Browses the workspace as if it held `names`: the answer, how many names were read, and the longest the server was held up. */
  async function browseHolding(names: Iterable<{ name: string; dir: boolean }>) {
    let read = 0;
    disk.names = function* () { for (const name of names) { read++; yield name; } };
    let held = 0;
    let last = performance.now();
    const beat = setInterval(() => { const now = performance.now(); held = Math.max(held, now - last); last = now; }, 5);
    try {
      const { status, body } = await browseCodeFolders(workspace, store);
      held = Math.max(held, performance.now() - last);
      expect(status).toBe(200);
      return { listing: body as { entries: Array<{ name: string }>; truncated?: true }, read, held };
    } finally {
      clearInterval(beat);
    }
  }
  const shuffled = (count: number) => Array.from({ length: count }, (_, i) => `Folder é ${String((i * 7919) % count).padStart(6, "0")}`);

  it("of fifty thousand folders is listed without holding up the server", async () => {
    const { listing, read, held } = await browseHolding(shuffled(50_000).map((name) => ({ name, dir: true })));
    expect(listing.entries).toHaveLength(1000);
    expect(listing.truncated).toBe(true);
    expect(read).toBeLessThanOrEqual(5_001);
    const names = listing.entries.map((e) => e.name);
    expect(names).toEqual([...names].sort());
    expect(held).toBeLessThan(1000);
  }, 60_000);

  it("is read for fifty thousand names and no further, and says it was cut", async () => {
    function* endless() { for (let i = 0; ; i++) yield { name: `file ${i}`, dir: false }; }
    const { listing, read } = await browseHolding(endless());
    expect(read).toBe(50_001);
    expect(listing).toMatchObject({ entries: [], truncated: true });
  }, 60_000);

  it("shows a folder that comes after thousands of files", async () => {
    function* names() { for (let i = 0; i < 40_000; i++) yield { name: `file ${i}`, dir: false }; yield { name: "mine", dir: true }; }
    const { listing } = await browseHolding(names());
    expect(listing.entries.map((e) => e.name)).toEqual(["mine"]);
    expect(listing).not.toHaveProperty("truncated");
  }, 60_000);
});

describe("thousands of code folders", () => {
  it("are not all asked about to say where to start: the last changed ones are", async () => {
    projects = Array.from({ length: 5000 }, (_, i) => ({ id: `p${i}`, name: `p${i}`, workspace: join(base, `parent ${i}`, "repo"), codeFolder: true, updatedAt: i }) as unknown as Project);
    mkdirSync(join(base, "parent 4990"));
    mkdirSync(join(base, "parent 100"));
    const { body } = await browseCodeFolders("", store);
    const places = (body as { places: Array<{ name: string }> }).places.map((p) => p.name);
    expect(places).toContain("parent 4990");
    expect(places).not.toContain("parent 100");
    expect(disk.asked.filter((path) => path.includes("parent ")).length).toBeLessThan(50);
  });
});
