// Every DPAPI step is a PowerShell launch, synchronous on the server's one
// thread. Boot asks for the master key from several stores (secrets, audit
// signing, sign-in storage, ...); each used to pay a probe and an open, four
// launches and about 3 s at boot on the owner's machine (2026-12-02). An
// existing key is now opened once per process, with no probe in front of it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

const launches = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: Record<string, unknown>) => {
      if (file === "powershell.exe") launches.count += 1;
      return actual.execFileSync(file, args, options as never);
    },
  };
});

const { dpapiStore, getOrCreateMasterKey } = await import("./keychain.js");
const onWindows = process.platform === "win32";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-dpapi-launch-"));
  launches.count = 0;
  delete process.env.LAX_DISABLE_OS_KEYCHAIN;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!onWindows)("the DPAPI master key", () => {
  it("opens an existing key with one PowerShell launch, and none for every later caller", () => {
    const key = randomBytes(32);
    dpapiStore(key, join(dir, "master.dpapi"));
    launches.count = 0;
    const first = getOrCreateMasterKey(dir);
    expect(first).toEqual({ key, provider: "dpapi" });
    expect(launches.count).toBe(1);
    for (let i = 0; i < 4; i++) expect(getOrCreateMasterKey(dir).key.equals(key)).toBe(true);
    expect(launches.count).toBe(1);
  });

  it("hands out copies: a caller wiping its key does not wipe the one kept", () => {
    const key = randomBytes(32);
    dpapiStore(key, join(dir, "master.dpapi"));
    getOrCreateMasterKey(dir).key.fill(0);
    expect(getOrCreateMasterKey(dir).key.equals(key)).toBe(true);
  });

  it("opens the file again once it was replaced, and returns the new key", () => {
    const sealed = join(dir, "master.dpapi");
    dpapiStore(randomBytes(32), sealed);
    getOrCreateMasterKey(dir);
    const replacement = randomBytes(32);
    dpapiStore(replacement, sealed);
    expect(getOrCreateMasterKey(dir).key.equals(replacement)).toBe(true);
  });

  it("still refuses a key that will not open rather than making a new one, probing DPAPI to tell why", () => {
    writeFileSync(join(dir, "master.dpapi"), Buffer.from("not a sealed key"));
    writeFileSync(join(dir, "secrets.enc"), "{}");
    expect(() => getOrCreateMasterKey(dir)).toThrow(/Refusing to auto-regenerate/);
    expect(launches.count).toBe(2); // the failed open, then the probe
  });

  it("forgets the kept key when its file is deleted, and makes a new one on a fresh store", () => {
    const sealed = join(dir, "master.dpapi");
    const first = getOrCreateMasterKey(dir).key;
    unlinkSync(sealed);
    const second = getOrCreateMasterKey(dir).key;
    expect(second.equals(first)).toBe(false);
    expect(getOrCreateMasterKey(dir).key.equals(second)).toBe(true);
  });
});
