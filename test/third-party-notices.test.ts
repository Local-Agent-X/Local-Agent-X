/**
 * THIRD_PARTY_NOTICES.md matches what ships: the vendor skill packs and the web
 * libraries public/vendor serves, each with its LICENSE (scripts/write-skill-notices.mjs).
 * A library dropped into public/vendor without a row and a LICENSE fails here.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

describe("third-party notices", () => {
  it("are current, and every public/vendor library has its license", () => {
    const run = spawnSync(process.execPath, [join(ROOT, "scripts", "write-skill-notices.mjs"), "--check"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});
