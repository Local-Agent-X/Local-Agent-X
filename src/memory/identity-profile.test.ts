// The Memory tab's card named the agent "Peter": a sync merge (2026-11-05)
// left a second Name line under "Retired names" in IDENTITY.md, and the card
// read the last Name line in the file, while the prompt names the first.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readIdentityProfile } from "./identity-profile.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function memDir(identity: string): string {
  const d = mkdtempSync(join(tmpdir(), "identity-profile-"));
  dirs.push(d);
  writeFileSync(join(d, "IDENTITY.md"), identity, "utf-8");
  return d;
}

describe("the agent's card", () => {
  it("names the agent by its first Name line, not one filed later in the file", async () => {
    const d = memDir([
      "# Agent Identity", "- Name: Primal", "- Emoji: x",
      "## Retired names — never use", "- gayatron (old joke name)", "The agent's name is Primal.", "- Name: Peter",
    ].join("\n"));
    const p = await readIdentityProfile(d);
    expect(p.named).toBe(true);
    expect(p.identity.name).toBe("Primal");
  });

  it("is unnamed while the Name line is the new install's placeholder", async () => {
    const p = await readIdentityProfile(memDir("# Agent Identity\n- Name: (not yet named)\n"));
    expect(p.named).toBe(false);
    expect(p.identity.name).toBe("");
  });
});
