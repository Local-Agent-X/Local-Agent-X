import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLaxDir } from "../lax-data-dir.js";
import type { ChannelIdentity } from "./router.js";

type Router = typeof import("./router.js");

const desktop: ChannelIdentity = { channel: "web", id: "desk" };
const phone: ChannelIdentity = { channel: "telegram", id: "42" };
const oldPhone: ChannelIdentity = { channel: "telegram", id: "77" };

let dataDir: string;
let previousDataDir: string | undefined;
let router: Router;

/** The router as a restarted app has it: only what is on disk. */
async function freshRouter(): Promise<Router> {
  vi.resetModules();
  return import("./router.js");
}

/** These tests write identity-links.json, which on a real install decides who shares the owner's chat. */
function expectDataDirIsTemporary(): void {
  const fromTemp = relative(realpathSync.native(tmpdir()), realpathSync.native(getLaxDir()));
  expect(fromTemp).not.toBe("");
  expect(fromTemp.startsWith("..") || isAbsolute(fromTemp)).toBe(false);
}

const sessionOf = (who: ChannelIdentity) => router.resolveSession(who.channel, who.id).sessionKey;

function expectOnOwnSession(who: ChannelIdentity): void {
  expect(router.resolveSession(who.channel, who.id)).toMatchObject({
    sessionKey: `${who.channel}:${who.id}`,
    isLinked: false,
  });
  expect(router.getGroupForUser(who.channel, who.id)).toBeNull();
}

function expectOnSharedSession(who: ChannelIdentity, sharedSession: string): void {
  expect(router.resolveSession(who.channel, who.id)).toMatchObject({ sessionKey: sharedSession, isLinked: true });
}

/** The desktop and two accounts on one messaging channel, all on one chat. */
function linkDesktopAndBothPhones(): string {
  router.linkIdentities(desktop, phone);
  router.linkIdentities(desktop, oldPhone);
  const shared = sessionOf(desktop);
  for (const who of [desktop, phone, oldPhone]) expectOnSharedSession(who, shared);
  return shared;
}

beforeEach(async () => {
  expectDataDirIsTemporary();
  previousDataDir = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "lax-session-router-"));
  process.env.LAX_DATA_DIR = dataDir;
  expectDataDirIsTemporary();
  router = await freshRouter();
  expect(router.getIdentityGroups()).toEqual([]);
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("unlinkIdentity", () => {
  it("takes only the named account off the shared chat, not the other account on its channel", () => {
    const shared = linkDesktopAndBothPhones();

    expect(router.unlinkIdentity(oldPhone.channel, oldPhone.id)).toBe(true);

    expectOnOwnSession(oldPhone);
    expectOnSharedSession(phone, shared);
    expectOnSharedSession(desktop, shared);
    expect(router.getGroupForUser(desktop.channel, desktop.id)?.identities).toEqual([desktop, phone]);
  });

  it.each([
    { position: "first", leaving: desktop, staying: [phone, oldPhone] },
    { position: "middle", leaving: phone, staying: [desktop, oldPhone] },
  ])("takes off the named account when it was linked $position of three", ({ leaving, staying }) => {
    const shared = linkDesktopAndBothPhones();

    expect(router.unlinkIdentity(leaving.channel, leaving.id)).toBe(true);

    expectOnOwnSession(leaving);
    for (const who of staying) expectOnSharedSession(who, shared);
  });

  it("keeps an account on another channel that has the same id as the one unlinked", () => {
    const sameIdOnWhatsApp: ChannelIdentity = { channel: "whatsapp", id: phone.id };
    router.linkIdentities(desktop, phone);
    router.linkIdentities(desktop, sameIdOnWhatsApp);
    const shared = sessionOf(desktop);
    expectOnSharedSession(sameIdOnWhatsApp, shared);

    expect(router.unlinkIdentity(phone.channel, phone.id)).toBe(true);

    expectOnOwnSession(phone);
    expectOnSharedSession(desktop, shared);
    expectOnSharedSession(sameIdOnWhatsApp, shared);
  });

  it("dissolves a two-account link, so both go back to their own sessions", () => {
    router.linkIdentities(desktop, phone);
    expectOnSharedSession(phone, sessionOf(desktop));

    expect(router.unlinkIdentity(phone.channel, phone.id)).toBe(true);

    expectOnOwnSession(phone);
    expectOnOwnSession(desktop);
    expect(router.getIdentityGroups()).toEqual([]);
  });

  it("returns false and changes nothing for an account that is not linked", () => {
    const shared = linkDesktopAndBothPhones();
    const before = structuredClone(router.getIdentityGroups());

    // Each shares its channel or its id with a linked account, but not both.
    expect(router.unlinkIdentity("telegram", "99")).toBe(false);
    expect(router.unlinkIdentity("whatsapp", phone.id)).toBe(false);

    expect(router.getIdentityGroups()).toEqual(before);
    for (const who of [desktop, phone, oldPhone]) expectOnSharedSession(who, shared);
  });

  it("still holds after a restart", async () => {
    const shared = linkDesktopAndBothPhones();
    router.unlinkIdentity(oldPhone.channel, oldPhone.id);

    router = await freshRouter();

    // Routing first: it reads what the module loaded when it started.
    expectOnSharedSession(desktop, shared);
    expectOnSharedSession(phone, shared);
    expectOnOwnSession(oldPhone);
  });

  it("leaves another person's linked chat alone", () => {
    const shared = linkDesktopAndBothPhones();
    const theirPhone: ChannelIdentity = { channel: "telegram", id: "500" };
    const theirWhatsApp: ChannelIdentity = { channel: "whatsapp", id: oldPhone.id };
    router.linkIdentities(theirPhone, theirWhatsApp);
    const theirShared = sessionOf(theirPhone);
    expect(theirShared).not.toBe(shared);
    const theirGroup = structuredClone(router.getGroupForUser(theirPhone.channel, theirPhone.id));

    // Once with accounts left in the group, once dissolving it.
    for (const who of [oldPhone, phone]) {
      expect(router.unlinkIdentity(who.channel, who.id)).toBe(true);
      expectOnSharedSession(theirPhone, theirShared);
      expectOnSharedSession(theirWhatsApp, theirShared);
    }
    expect(router.getIdentityGroups()).toEqual([theirGroup]);
  });
});
