import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const asked = vi.hoisted(() => [] as string[]);
vi.mock("../../security/layer/on-disk-name.js", async (original) => {
  const real = await original<typeof import("../../security/layer/on-disk-name.js")>();
  return { ...real, onDiskPath: (path: string) => { asked.push(path); return real.onDiskPath(path); } };
});
const { SystemFolders } = await import("./system-folders.js");

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-system-folders-")));
const WORKSPACE = "D:\\agent\\workspace";

beforeEach(() => {
  for (const [name, value] of Object.entries({
    SystemRoot: "C:\\WINDOWS", ProgramData: "C:\\ProgramData", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)",
    ProgramW6432: "C:\\Program Files", USERPROFILE: "C:\\Users\\sam", HOME: "C:\\Users\\sam", PUBLIC: "C:\\Users\\Public",
    APPDATA: "C:\\Users\\sam\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\sam\\AppData\\Local",
  })) vi.stubEnv(name, value);
  asked.length = 0;
});
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { rmSync(base, { recursive: true, force: true }); });

const hidden = (paths: string[], saved: string[] = [], workspace = WORKSPACE) => {
  const system = new SystemFolders(workspace, saved);
  return paths.filter((path) => system.hides(path));
};

describe.runIf(process.platform === "win32")("the folders of Windows itself", () => {
  it("are the ones it reports and the ones it makes at the top of a drive, with all that is in them, in any case", () => {
    const paths = [
      "C:\\Windows", "c:\\windows\\System32", "C:\\ProgramData", "C:\\PROGRAMDATA\\x", "C:\\Program Files\\Git", "C:\\Program Files (x86)",
      "C:\\Users\\sam\\AppData", "C:\\Users\\sam\\AppData\\LocalLow", "C:\\Users\\Default",
      "C:\\$Recycle.Bin", "D:\\$RECYCLE.BIN\\S-1-5", "D:\\System Volume Information", "E:\\WindowsApps", "D:\\found.000",
      "C:\\Recovery", "C:\\PerfLogs", "C:\\Windows.old\\Users", "C:\\$WinREAgent",
    ];
    expect(hidden(paths)).toEqual(paths);
  });

  it("are not a person's folders of the same names somewhere else", () => {
    expect(hidden([
      "C:\\", "D:\\", "C:\\Users", "C:\\Users\\sam", "C:\\Users\\Public", "C:\\Windows tools", "C:\\inetpub\\wwwroot",
      "D:\\Windows", "D:\\projects\\windows", "D:\\projects\\AppData", "D:\\ProgramData", "D:\\Recovery", "D:\\Default",
      "C:\\dev\\Program Files", "C:\\dev\\$Recycle.Bin", "C:\\dev\\System Volume Information", "C:\\Users\\sam\\Recovery",
    ])).toEqual([]);
  });

  it("follow what the machine says, and never make a whole drive the system's", () => {
    vi.stubEnv("SystemRoot", "E:\\Win");
    vi.stubEnv("ProgramData", "F:\\Shared");
    vi.stubEnv("LOCALAPPDATA", "G:\\");
    vi.stubEnv("ProgramFiles", "");
    expect(hidden(["E:\\Win", "E:\\Recovery", "F:\\Shared\\x", "C:\\Windows", "C:\\ProgramData", "C:\\Recovery", "G:\\dev"])).toEqual(["E:\\Win", "E:\\Recovery", "F:\\Shared\\x"]);
  });

  it("never hide the workspace or a saved code folder, and open the one a saved folder is in", () => {
    const local = "C:\\Users\\sam\\AppData\\Local";
    const system = new SystemFolders(`${local}\\agent\\workspace`, [`${local.toUpperCase()}\\dev\\one`, "C:\\Users\\sam", "C:\\"]);
    for (const path of [`${local}\\agent\\workspace\\x`, `${local}\\dev\\one`, `${local}\\dev\\one\\src`]) expect(system.hides(path), path).toBe(false);
    for (const path of [local, `${local}\\dev`, `${local}\\dev\\two`, `${local}\\agent`, "C:\\Windows"]) expect(system.hides(path), path).toBe(true);
    expect(system.opens(`${local}\\dev`)).toBe(true);
    for (const path of [local, `${local}\\dev\\two`, `${local}\\agent`]) expect(system.opens(path), path).toBe(false);
  });

  it("shows all of a saved folder that is itself one of them", () => {
    expect(hidden(["C:\\Users\\sam\\AppData\\Local\\x", "C:\\Windows"], ["C:\\Users\\sam\\AppData"])).toEqual(["C:\\Windows"]);
  });

  it("are found when the machine or a saved folder names them by a short name or through a link", (ctx) => {
    const long = join(base, "a rather long profile name");
    mkdirSync(join(long, "AppData", "Local", "dev", "one"), { recursive: true });
    symlinkSync(long, join(base, "linked"), "junction");
    vi.stubEnv("SystemRoot", join(base, "Windows"));
    const short = execSync(`cmd /c for %I in ("${long}") do @echo %~sI`, { encoding: "utf8" }).trim();
    const spellings = [join(base, "linked"), ...(short.toLowerCase() === long.toLowerCase() ? [] : [short])];
    for (const home of spellings) {
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("LOCALAPPDATA", join(home, "AppData", "Local"));
      const dev = join(long, "AppData", "Local", "dev");
      expect(hidden([long, dev]), home).toEqual([dev]);
      expect(hidden([join(dev, "one"), join(dev, "two")], [join(home, "AppData", "Local", "dev", "one")]), home).toEqual([join(dev, "two")]);
    }
    if (spellings.length === 1) ctx.skip();
  });

  it("asks no disk about a path it judges, nor any drive but Windows' own about anything", () => {
    vi.stubEnv("APPDATA", "Q:\\profiles\\sam\\Roaming");
    const system = new SystemFolders(WORKSPACE, ["Q:\\gone\\PROJEC~1", "C:\\dev\\one", "\\\\server\\share\\x"]);
    expect(asked.filter((path) => !/^C:\\(Windows|Program|Users)/i.test(path))).toEqual([]);
    asked.length = 0;
    expect(system.hides("Q:\\profiles\\sam\\Roaming\\x")).toBe(true);
    system.hides("C:\\Windows\\missing");
    system.opens("Q:\\gone");
    expect(asked).toEqual([]);
  });
});

it.runIf(process.platform !== "win32")("hides nothing on another system", () => {
  vi.stubEnv("SystemRoot", "/windows");
  expect(hidden(["/windows", "/$RECYCLE.BIN", "/home/sam/AppData"], [], "/home/sam/workspace")).toEqual([]);
});
