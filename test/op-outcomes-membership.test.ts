/**
 * The tool-membership A/B arms of the op-outcomes rig: the profile the rig
 * writes into an isolated data dir must load, and must resolve to the
 * membership its providers.json entry names. A profile the loader rejects is
 * ignored with a warning, so an arm that silently ran at the default would
 * otherwise read as a result.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeMembershipProfile } from "../eval/op-outcomes/isolated.mjs";
import { DESKTOP_ENV } from "../src/desktop-contract/env.js";
import { _resetModelProfilesForTests, modelToolMembership, resolveModelProfile } from "../src/local-runtimes/model-profile.js";

const REPO_ROOT = resolve(__dirname, "..");
const dirs: string[] = [];

function armDataDir(provider: string, model: string, membership: string): string {
  const dataDir = mkdtempSync(join(tmpdir(), "lax-membership-"));
  dirs.push(dataDir);
  writeMembershipProfile(REPO_ROOT, dataDir, provider, model, membership);
  vi.stubEnv(DESKTOP_ENV.DATA_DIR, dataDir);
  _resetModelProfilesForTests();
  return dataDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  _resetModelProfilesForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("op-outcomes membership arms", () => {
  it("gives a model with no bundled profile a whole one that loads as a strong model", () => {
    armDataDir("anthropic", "claude-sonnet-5-5", "essentials");
    const profile = resolveModelProfile("claude-sonnet-5-5");
    expect(profile?.source).toBe("user");
    expect(profile?.tier).toBe("A");
    expect(modelToolMembership("claude-sonnet-5-5")).toBe("essentials");
  });

  it("overrides only the membership of a model that has a bundled profile", () => {
    armDataDir("codex", "gpt-5.6-sol", "catalog");
    const profile = resolveModelProfile("gpt-5.6-sol");
    expect(profile?.source).toBe("bundled+user");
    expect(modelToolMembership("gpt-5.6-sol")).toBe("catalog");
  });

  it("names every arm in providers.json with a membership the loader accepts", async () => {
    const { providers } = (await import("../eval/op-outcomes/providers.json", { with: { type: "json" } })).default as {
      providers: Array<{ label: string; provider: string; model: string; toolMembership?: string }>;
    };
    const arms = providers.filter((p) => p.toolMembership);
    expect(arms.length).toBeGreaterThan(0);
    for (const arm of arms) {
      armDataDir(arm.provider, arm.model, arm.toolMembership!);
      expect(modelToolMembership(arm.model), arm.label).toBe(arm.toolMembership);
    }
  });
});
