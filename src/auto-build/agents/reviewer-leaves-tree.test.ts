import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leavingReviewedTreeAsFound } from "./reviewer-leaves-tree.js";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** A project as a chunk leaves it for review: committed files, the worker's
 *  uncommitted edit and its new untracked file. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-reviewed-tree-"));
  roots.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(dir, "app.js"), "export const a = 1;\n");
  writeFileSync(join(dir, "kept.js"), "keep\n");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  writeFileSync(join(dir, "app.js"), "export const a = 2; // the worker's edit\n");
  writeFileSync(join(dir, "new.js"), "the worker's new file\n");
  return dir;
}

// A build reviewer's shell is not fenced, so it can run the project's tests;
// what it changes in the code it reviews must not land as the worker's work.
describe("a reviewer leaves the code it reviews as it found it", () => {
  it("puts back what the reviewer changed, deleted or added, and leaves its probe folder and ignored files", async () => {
    const dir = project();
    const { putBack } = await leavingReviewedTreeAsFound(dir, ".skeptic", async () => {
      writeFileSync(join(dir, "app.js"), "broken by the reviewer\n");
      writeFileSync(join(dir, "new.js"), "rewritten by the reviewer\n");
      unlinkSync(join(dir, "kept.js"));
      writeFileSync(join(dir, "stray.js"), "the reviewer's\n");
      mkdirSync(join(dir, ".skeptic"));
      writeFileSync(join(dir, ".skeptic", "probe.test.js"), "probe\n");
      mkdirSync(join(dir, "node_modules"));
      writeFileSync(join(dir, "node_modules", "dep.js"), "installed\n");
    });
    expect(readFileSync(join(dir, "app.js"), "utf-8")).toBe("export const a = 2; // the worker's edit\n");
    expect(readFileSync(join(dir, "new.js"), "utf-8")).toBe("the worker's new file\n");
    expect(readFileSync(join(dir, "kept.js"), "utf-8")).toBe("keep\n");
    expect(existsSync(join(dir, "stray.js"))).toBe(false);
    expect(existsSync(join(dir, ".skeptic", "probe.test.js"))).toBe(true);
    expect(existsSync(join(dir, "node_modules", "dep.js"))).toBe(true);
    expect(putBack.sort()).toEqual(["app.js", "kept.js", "new.js", "stray.js"]);
  });

  it("changes nothing after a reviewer that only read", async () => {
    const dir = project();
    const { value, putBack } = await leavingReviewedTreeAsFound(dir, ".skeptic", async () => "holds");
    expect(value).toBe("holds");
    expect(putBack).toEqual([]);
  });

  it("runs the review all the same in a folder git cannot read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-reviewed-plain-"));
    roots.push(dir);
    const { value } = await leavingReviewedTreeAsFound(dir, ".skeptic", async () => "ran");
    expect(value).toBe("ran");
  });
});
