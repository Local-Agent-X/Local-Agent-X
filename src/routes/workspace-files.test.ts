// browseWorkspaceFolder — one workspace folder for the phone's file explorer
// (2026-10-24): what it lists, and what it never lists or reaches.
// POST /api/workspace/files/<name>/rename — what a rename leaves on disk, and
// that it never replaces another document or reaches outside the workspace.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { browseWorkspaceFolder, handleWorkspaceFilesRoutes } from "./workspace-files.js";

let root: string;
let ws: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ws-browse-"));
  ws = join(root, "workspace");
  mkdirSync(join(ws, "resume-agency"), { recursive: true });
  mkdirSync(join(ws, "apps", "shop", "node_modules"), { recursive: true });
  writeFileSync(join(ws, "resume-agency", "resume.pdf"), "pdf");
  writeFileSync(join(ws, "loogle.html"), "<html>");
  writeFileSync(join(ws, ".hidden"), "x");
  writeFileSync(join(ws, "apps", "shop", ".env"), "SECRET=1");
  writeFileSync(join(ws, "apps", "shop", "index.html"), "<html>");
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "private.txt"), "mine");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("browseWorkspaceFolder", () => {
  it("lists the top folder: folders first, then files, without dot-files", () => {
    const listing = browseWorkspaceFolder(ws, "")!;
    expect(listing.dir).toBe("");
    expect(listing.entries.map((e) => `${e.kind}:${e.path}`)).toEqual(["dir:apps", "dir:resume-agency", "file:loogle.html"]);
  });

  it("lists a nested folder with workspace paths, never node_modules or a credential file", () => {
    const listing = browseWorkspaceFolder(ws, "apps/shop")!;
    expect(listing.dir).toBe("apps/shop");
    expect(listing.entries.map((e) => e.path)).toEqual(["apps/shop/index.html"]);
    expect(browseWorkspaceFolder(ws, "resume-agency")!.entries[0]).toMatchObject({ name: "resume.pdf", kind: "file", size: 3 });
  });

  it("refuses a folder outside the workspace, a file, and a missing folder", () => {
    expect(browseWorkspaceFolder(ws, "../outside")).toBeNull();
    expect(browseWorkspaceFolder(ws, "loogle.html")).toBeNull();
    expect(browseWorkspaceFolder(ws, "nope")).toBeNull();
  });

  it("neither lists nor follows a link planted in the workspace", () => {
    symlinkSync(join(root, "outside"), join(ws, "escape"), "junction");
    expect(browseWorkspaceFolder(ws, "")!.entries.map((e) => e.name)).not.toContain("escape");
    expect(browseWorkspaceFolder(ws, "escape")).toBeNull();
  });

  it("cuts files, never folders, when a folder holds more than the cap, and says so", () => {
    const big = join(ws, "big");
    mkdirSync(big);
    for (let i = 0; i < 998; i++) writeFileSync(join(big, `a${String(i).padStart(4, "0")}.txt`), "");
    mkdirSync(join(big, "y-folder"));
    mkdirSync(join(big, "z-folder"));
    const atCap = browseWorkspaceFolder(ws, "big")!;
    expect(atCap.entries).toHaveLength(1000);
    expect(atCap).not.toHaveProperty("truncated");

    mkdirSync(join(big, "zz-folder"));
    const over = browseWorkspaceFolder(ws, "big")!;
    expect(over.truncated).toBe(true);
    expect(over.entries).toHaveLength(1000);
    expect(over.entries.slice(0, 4).map((e) => e.name)).toEqual(["y-folder", "z-folder", "zz-folder", "a0000.txt"]);
    expect(over.entries.at(-1)!.name).toBe("a0996.txt");
  });
});

/** Every file under the test's temp folder, outside the workspace included, with its content. */
function filesOnDisk(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(root, path).split(sep).join("/")] = readFileSync(path, "utf-8");
  }
  return files;
}

/** Send one rename through the real route, with this test's temp folder as the workspace. */
async function rename(oldName: string, body: unknown): Promise<{ status: number; body: unknown }> {
  expect(realpathSync(ws).startsWith(realpathSync(tmpdir()) + sep), "the workspace is a temp folder").toBe(true);
  const answers: Array<{ status: number; body: unknown }> = [];
  const claimed = await handleWorkspaceFilesRoutes(
    "POST",
    new URL(`http://localhost/api/workspace/files/${encodeURIComponent(oldName)}/rename`),
    Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage,
    {} as ServerResponse,
    (status, data) => { answers.push({ status, body: data }); },
    ws,
  );
  expect(claimed).toBe(true);
  expect(answers).toHaveLength(1);
  return answers[0];
}

describe("renaming a workspace file", () => {
  beforeEach(() => {
    writeFileSync(join(ws, "draft.md"), "the draft");
    writeFileSync(join(ws, "report.md"), "the report");
  });

  it("refuses the name of another document, and both keep their content", async () => {
    const before = filesOnDisk();
    expect(await rename("draft.md", { name: "report.md" })).toEqual({ status: 409, body: { error: "Target already exists" } });
    expect(readFileSync(join(ws, "draft.md"), "utf-8")).toBe("the draft");
    expect(readFileSync(join(ws, "report.md"), "utf-8")).toBe("the report");
    expect(filesOnDisk()).toEqual(before);
  });

  it("moves the content to a free name and touches nothing else", async () => {
    const { "workspace/draft.md": draft, ...others } = filesOnDisk();
    expect(await rename("draft.md", { name: "  final version.md " })).toEqual({ status: 200, body: { ok: true, name: "final version.md" } });
    expect(filesOnDisk()).toEqual({ ...others, "workspace/final version.md": draft });
  });

  it("answers 409 for the file's own name and keeps the file", async () => {
    const before = filesOnDisk();
    expect((await rename("draft.md", { name: "draft.md" })).status).toBe(409);
    expect(filesOnDisk()).toEqual(before);
  });

  it("treats a name differing only in letter case as taken where the disk does", async () => {
    // The disk decides: Windows and macOS normally find draft.md under DRAFT.md, Linux does not.
    const sameFile = existsSync(join(ws, "DRAFT.md"));
    const { "workspace/draft.md": draft, ...others } = filesOnDisk();
    expect((await rename("draft.md", { name: "DRAFT.md" })).status).toBe(sameFile ? 409 : 200);
    expect(filesOnDisk()).toEqual({ ...others, [sameFile ? "workspace/draft.md" : "workspace/DRAFT.md"]: draft });
  });

  it("refuses a changed, missing or disallowed extension", async () => {
    writeFileSync(join(ws, "page.html"), "<p>");
    const before = filesOnDisk();
    const refusals: Array<[from: string, to: string, error: string]> = [
      ["draft.md", "draft.txt", "Extension must match"],
      ["draft.md", "draft.html", "Extension not allowed"],
      ["draft.md", "draft", "Extension not allowed"],
      ["page.html", "other.html", "Extension not allowed"],
      ["page.html", "page.md", "Extension not allowed"],
    ];
    for (const [from, to, error] of refusals) {
      expect(await rename(from, { name: to }), `${from} to ${to}`).toEqual({ status: 400, body: { error } });
    }
    expect(filesOnDisk()).toEqual(before);
  });

  it("neither moves a file out of the workspace nor takes one from outside", async () => {
    // A sibling whose name starts with the workspace folder's own name.
    mkdirSync(join(root, "workspace-other"));
    writeFileSync(join(root, "workspace-other", "theirs.md"), "theirs");
    const before = filesOnDisk();
    const invalid = { status: 400, body: { error: "Invalid filename" } };
    for (const to of [
      "../outside/x.md", "..\\outside\\x.md", "../workspace-other/x.md", "..\\workspace-other\\x.md",
      "../x.md", "apps/x.md", join(root, "outside", "x.md"), join(root, "workspace-other", "x.md"),
    ]) {
      expect(await rename("draft.md", { name: to }), `to ${to}`).toEqual(invalid);
    }
    for (const from of ["../outside/private.txt", "..\\outside\\private.txt", join(root, "outside", "private.txt")]) {
      expect(await rename(from, { name: "taken.txt" }), `from ${from}`).toEqual(invalid);
    }
    expect(await rename("../workspace-other/theirs.md", { name: "taken.md" })).toEqual(invalid);
    expect(filesOnDisk()).toEqual(before);
  });

  it("answers 404 for a missing file and creates nothing", async () => {
    const before = filesOnDisk();
    expect(await rename("gone.md", { name: "found.md" })).toEqual({ status: 404, body: { error: "File not found" } });
    expect(filesOnDisk()).toEqual(before);
  });
});
