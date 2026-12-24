// delete_file on a folder: the whole folder goes to the app trash and
// restore_file brings it back (Peter, 2026-09-25: "recovering a whole folder is
// important"). The containment refusals are exercised through the pure
// function with temp roots, so no test ever aims a delete at a real workspace.
// The data folder is also exercised through delete_file itself, on a data folder
// this file makes under the OS temp folder: if the refusal ever fails, only the
// test's own files are at stake.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const TEMP_PREFIX = "lax-delete-folder-";
const prevData = process.env.LAX_DATA_DIR;
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), TEMP_PREFIX)));
  process.env.LAX_DATA_DIR = join(base, "lax-data");
  mkdirSync(process.env.LAX_DATA_DIR, { recursive: true });
});
afterAll(() => {
  if (prevData === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevData;
  rmSync(base, { recursive: true, force: true });
});

function tree(root: string): void {
  mkdirSync(join(root, "chunks", "deep"), { recursive: true });
  writeFileSync(join(root, "manifest.json"), '{"n":3}');
  writeFileSync(join(root, "chunks", "a.js"), "a");
  writeFileSync(join(root, "chunks", "deep", "b.js"), "b");
}

describe("delete_file on a folder — whole, to the trash, restorable", () => {
  it("moves the folder to the app trash, says how to restore it, and restore_file brings it all back", async () => {
    const { deleteFileTool } = await import("./read-write-tools.js");
    const { restoreDeleted } = await import("../trash-restore.js");
    const dir = join(base, "work", "build-cache");
    tree(dir);

    const r = await deleteFileTool.execute({ path: dir });
    expect(r.isError).toBeFalsy();
    expect(String(r.content)).toContain("Deleted the folder");
    expect(String(r.content)).toContain("3 files");
    expect(String(r.content)).toContain("restore_file");
    expect(existsSync(dir)).toBe(false);

    const back = restoreDeleted(dir);
    expect(back).toMatchObject({ restored: dir, tier: "lax" });
    expect(readFileSync(join(dir, "chunks", "deep", "b.js"), "utf8")).toBe("b");
    expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe('{"n":3}');
  });
});

/** Everything under `root`: a file with its content, a folder as null. */
function contents(root: string): Record<string, string | null> {
  const names = readdirSync(root, { recursive: true, encoding: "utf8" }).sort();
  return Object.fromEntries(names.map((name) => {
    const path = join(root, name);
    return [name, statSync(path).isDirectory() ? null : readFileSync(path, "utf8")];
  }));
}

/** `target`, once it is proven to be inside this file's own temp folder. */
function ownTempFolder(target: string): string {
  const real = realpathSync(target);
  if (!real.startsWith(join(realpathSync(tmpdir()), TEMP_PREFIX)) || !real.startsWith(base + sep)) {
    throw new Error(`the test would delete ${real}, which is not its own temp folder`);
  }
  return target;
}

describe("delete_file on the data folder — refused, nothing moved", () => {
  let holder: string;
  let laxData: string;
  let sharedData: string | undefined;

  beforeAll(() => {
    sharedData = process.env.LAX_DATA_DIR;
    holder = join(base, "holder");
    laxData = join(holder, "lax-data");
    tree(holder);
    mkdirSync(join(laxData, "memory"), { recursive: true });
    writeFileSync(join(laxData, "settings.json"), '{"kept":true}');
    writeFileSync(join(laxData, "memory", "facts.md"), "a fact");
    process.env.LAX_DATA_DIR = laxData;
  });
  afterAll(() => {
    process.env.LAX_DATA_DIR = sharedData;
  });

  async function expectRefusedIntact(target: string): Promise<void> {
    const { deleteFileTool } = await import("./read-write-tools.js");
    const { workspaceRoot } = await import("../config.js");
    const { getLaxDir } = await import("../lax-data-dir.js");
    expect(getLaxDir()).toBe(laxData);
    workspaceRoot(); // the first config load may write its file: before the listing, not during the delete
    const before = contents(holder);
    expect(before).toMatchObject({ "manifest.json": '{"n":3}', [join("lax-data", "memory", "facts.md")]: "a fact" });

    const r = await deleteFileTool.execute({ path: ownTempFolder(target) });
    const said = String(r.content);
    expect(said).toContain("Refusing to delete the folder");
    expect(said).toContain("it contains Local Agent X's data folder");
    expect(said).toContain("Nothing was deleted");
    expect(r.isError).toBe(true);
    // The trash is inside the data folder, so this listing covers it too.
    expect(contents(holder)).toEqual(before);
  }

  it("refuses a folder that contains the data folder", async () => {
    await expectRefusedIntact(holder);
  });

  it("refuses the data folder itself", async () => {
    await expectRefusedIntact(laxData);
  });

  it("refuses the same folder under its other spellings", async () => {
    // The plain spelling first: with the refusal gone, this stops here.
    await expectRefusedIntact(holder);
    await expectRefusedIntact(holder + sep);
    await expectRefusedIntact([holder, "chunks", "deep", "..", ".."].join(sep));
    await expectRefusedIntact([laxData, "memory", ".."].join(sep) + sep);
    // Windows paths compare without case; elsewhere another case is another name.
    if (process.platform === "win32") {
      const recased = join(base, "HOLDER");
      // Checked on the pure function only, never by aiming the tool at it: the
      // trash is inside this folder, so a missed refusal of this spelling would
      // copy the folder into itself without end.
      const { folderDeleteRefusal } = await import("./delete-folder.js");
      const elsewhere = join(base, "elsewhere");
      const roots = { workspace: elsewhere, platform: elsewhere, laxData, home: elsewhere, protectedPaths: [] };
      expect(folderDeleteRefusal(recased, roots)).toMatch(/data folder/);
    }
  });
});

describe("folderDeleteRefusal — the folders no card can make safe", () => {
  it("refuses the workspace root and its ancestors, the install, the data dir, protected files, apps; allows an ordinary subfolder", async () => {
    const { folderDeleteRefusal } = await import("./delete-folder.js");
    const ws = join(base, "roots", "home", "workspace");
    const platform = join(base, "roots", "install");
    const laxData = join(base, "roots", "home", ".lax");
    for (const d of [join(ws, "client-data", "build-cache"), join(ws, "apps", "calendar", "src"), join(platform, "src", "security"), laxData]) mkdirSync(d, { recursive: true });
    const roots = { workspace: ws, platform, laxData, home: join(base, "roots", "home"), protectedPaths: [join(platform, "src", "security")] };

    expect(folderDeleteRefusal(ws, roots)).toMatch(/workspace root/);
    expect(folderDeleteRefusal(join(base, "roots", "home"), roots)).toMatch(/workspace root|data folder|home/);
    expect(folderDeleteRefusal(platform, roots)).toMatch(/installation/);
    expect(folderDeleteRefusal(join(platform, "src"), roots)).toMatch(/protected file/);
    expect(folderDeleteRefusal(laxData, roots)).toMatch(/data folder/);
    expect(folderDeleteRefusal(join(ws, "apps", "calendar"), roots)).toMatch(/app_delete\(\{ id: "calendar" \}\)/);
    expect(folderDeleteRefusal(join(ws, "apps", "calendar", "src"), roots)).toBeNull();
    expect(folderDeleteRefusal(join(ws, "client-data", "build-cache"), roots)).toBeNull();
    expect(folderDeleteRefusal(join(ws, "client-data"), roots)).toBeNull();
  });

  it("counts files with a cap", async () => {
    const { folderFileCount } = await import("./delete-folder.js");
    const d = join(base, "count");
    tree(d);
    expect(folderFileCount(d)).toBe("3");
    expect(folderFileCount(join(base, "nope"))).toBe("0");
  });
});
