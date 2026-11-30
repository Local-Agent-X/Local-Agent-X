// What a publish left to do stays pinned in the inbox until cleared, and a
// chat working in that repository (or a folder in it) is shown it; one in
// another repository is not.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inboxStore } from "./index.js";
import { inboxPublishFollowUps, openPublishFollowUps } from "./publish-follow-ups.js";

const prev = process.env.LAX_DATA_DIR;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-inbox-followups-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const repo = join(tmpdir(), "apps", "shop-helper");
const rules = { severity: "amber", location: "firestore.rules:208", problem: "Anyone can write usage without signing in.", fix: "Require App Check." };

describe("publish follow-ups", () => {
  it("pins one item per change set, and a retry of the same one updates it", () => {
    expect(inboxPublishFollowUps({ repoRoot: repo, fingerprint: "a".repeat(64), summary: "firebase deploy from repo", findings: [rules] })).toBe(true);
    inboxPublishFollowUps({ repoRoot: repo, fingerprint: "a".repeat(64), summary: "firebase deploy from repo", findings: [rules] });
    const items = inboxStore().list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "notice", needsYou: true, title: "1 follow-up from publishing shop-helper" });
    expect(items[0].body).toContain("amber firestore.rules:208: Anyone can write usage without signing in. Fix: Require App Check.");
  });

  it("posts nothing when nothing is left to do", () => {
    expect(inboxPublishFollowUps({ repoRoot: repo, fingerprint: "b", summary: "s", findings: [] })).toBe(false);
    expect(inboxStore().list()).toEqual([]);
  });

  it("is shown to a chat in that repository or a folder in it, until cleared", () => {
    inboxPublishFollowUps({ repoRoot: repo, fingerprint: "c".repeat(64), summary: "s", findings: [rules, { ...rules, severity: "red", location: "src/a.ts:3" }] });
    expect(openPublishFollowUps([repo])).toHaveLength(2);
    expect(openPublishFollowUps([join(repo, "src", "a.ts")])[1]).toMatch(/^red src\/a\.ts:3: /);
    expect(openPublishFollowUps([join(tmpdir(), "apps", "shop-helper-two")])).toEqual([]);
    expect(openPublishFollowUps([])).toEqual([]);
    inboxStore().dismiss(inboxStore().list()[0].id);
    expect(openPublishFollowUps([repo])).toEqual([]);
  });
});
