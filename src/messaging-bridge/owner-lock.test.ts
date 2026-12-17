import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAIM_WINDOW_MS, OwnerLock } from "./owner-lock.js";
import { messagingChannelIds, type MessagingChannelId } from "../session/channel-registry.js";

// Every bot-token channel default-denies: a fresh bot answers nobody until
// its owner claims it inside a window the user opened. The table lists every
// channel, so a new one fails here until it says how it locks.
const ANY = (ids: string[]) => new Set(ids.filter(Boolean));
const LOCKED_BY_OWNER: Record<MessagingChannelId, boolean> = {
  telegram: true, discord: true, slack: true,
  // A QR pairing proves ownership: the linked account is the owner.
  whatsapp: false,
};

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "owner-lock-")); });
afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });

describe("OwnerLock", () => {
  it("remembers the user turned the channel on, across a restart and an owner change", () => {
    const lock = new OwnerLock(dataDir, "discord", ANY);
    expect(lock.turnedOn()).toBe(false);
    lock.setTurnedOn(true);
    lock.set(["111111111111111111"]);
    const after = new OwnerLock(dataDir, "discord", ANY);
    expect(after.turnedOn()).toBe(true);
    expect(after.ids()).toEqual(["111111111111111111"]);
    after.setTurnedOn(false);
    expect(new OwnerLock(dataDir, "discord", ANY).turnedOn()).toBe(false);
    expect(new OwnerLock(dataDir, "discord", ANY).ids()).toEqual(["111111111111111111"]);
  });

  it("lists every channel's locking", () => {
    expect(Object.keys(LOCKED_BY_OWNER).sort()).toEqual([...messagingChannelIds()].sort());
  });

  for (const channel of messagingChannelIds().filter((id) => LOCKED_BY_OWNER[id])) {
    it(`${channel}: refuses everyone while unowned, claims inside the window, then refuses strangers`, () => {
      vi.useFakeTimers();
      const lock = new OwnerLock(dataDir, channel, ANY);
      expect(lock.admit("a", "A")).toMatchObject({ admitted: false });
      expect(lock.openClaim().ok).toBe(true);
      expect(lock.admit("a", "A")).toEqual({ admitted: true, claimed: true });
      expect(lock.admit("b", "B")).toEqual({ admitted: false, reply: "Access denied. This bot is locked to its owner." });
      expect(lock.openClaim().ok).toBe(false);
      expect(new OwnerLock(dataDir, channel, ANY).ids()).toEqual(["a"]);
    });
  }

  it("lets a window expire without granting anything", () => {
    vi.useFakeTimers();
    const lock = new OwnerLock(dataDir, "discord", ANY);
    lock.openClaim();
    vi.advanceTimersByTime(CLAIM_WINDOW_MS + 1);
    expect(lock.admit("a", "A")).toMatchObject({ admitted: false });
    expect(lock.ids()).toEqual([]);
  });

  it("names the channel's own Settings page in the refusal", () => {
    expect(new OwnerLock(dataDir, "slack", ANY).admit("a", "A")).toMatchObject({ reply: expect.stringContaining("Communication → Slack") });
  });

  it("saves the shape it reads, in the channel's own file", () => {
    new OwnerLock(dataDir, "slack", ANY).set(["U1"]);
    expect(JSON.parse(readFileSync(join(dataDir, "slack-config.json"), "utf-8"))).toEqual({ allowedChatIds: ["U1"] });
  });
});
