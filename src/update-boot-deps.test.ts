// The server's first boot step, for an update that landed but still owes the
// install its packages: without the desktop the server installs them itself;
// under it the desktop already tried, so the server only tells the user. The
// record and the inbox are the real ones; npm and the update recovery are not.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ recovery: "none" as string, npm: vi.fn() }));
vi.mock("./ota-update.js", () => ({ OTAManager: class { recoverAtBoot = async () => h.recovery; } }));
vi.mock("./self-edit/sandbox-gates.js", () => ({ runNpmAt: h.npm }));

const { recoverUpdateAtBoot } = await import("./update-boot-recovery.js");
const { inboxStore } = await import("./inbox/index.js");
const { DESKTOP_ENV } = await import("./desktop-contract/env.js");
const { pendingDepsInstall, recordDepsInstallPending } = await import("./desktop-contract/deps-install-pending.js");

const saved = { data: process.env[DESKTOP_ENV.DATA_DIR], parent: process.env[DESKTOP_ENV.PARENT_PID] };
function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
}

const installed = { ok: true, durationMs: 1, stdout: "", stderr: "" };
const refused = { ok: false, durationMs: 1, stdout: "", stderr: "npm error code E404" };
let root = "";
let install = "";
const log = { info: vi.fn(), warn: vi.fn() };
const boot = () => recoverUpdateAtBoot(log, install);
const openNotices = () => inboxStore().list().filter((i) => !i.resolvedAt).map((i) => i.title);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-boot-recovery-"));
  install = join(root, "install");
  mkdirSync(join(install, "desktop"), { recursive: true });
  setEnv(DESKTOP_ENV.DATA_DIR, root);
  setEnv(DESKTOP_ENV.PARENT_PID, undefined);
  h.recovery = "none";
  h.npm.mockReset().mockResolvedValue(installed);
});
afterEach(() => {
  setEnv(DESKTOP_ENV.DATA_DIR, saved.data);
  setEnv(DESKTOP_ENV.PARENT_PID, saved.parent);
  rmSync(root, { recursive: true, force: true });
});

describe("an install an update left to the next start", () => {
  it("costs an ordinary start nothing", async () => {
    await boot();
    expect(h.npm).not.toHaveBeenCalled();
    expect(openNotices()).toEqual([]);
  });

  it("is finished by a server started without the desktop", async () => {
    recordDepsInstallPending(join(install, "desktop"), "npm error code EPERM");
    await boot();
    expect(h.npm.mock.calls).toEqual([[join(install, "desktop"), ["install", "--no-save"]]]);
    expect(pendingDepsInstall(join(install, "desktop"))).toBeNull();
    expect(openNotices()).toEqual([]);
  });

  it("stays on record and is told to the user when it fails again, until a start finishes it", async () => {
    recordDepsInstallPending(install, "npm error code EPERM");
    h.npm.mockResolvedValue(refused);
    await boot();
    expect(pendingDepsInstall(install)).not.toBeNull();
    expect(openNotices()).toEqual(["An update has not finished installing"]);

    h.npm.mockResolvedValue(installed);
    await boot();
    expect(openNotices()).toEqual([]);
  });

  it("is only told, not tried, under the desktop, which installs before it starts the server", async () => {
    setEnv(DESKTOP_ENV.PARENT_PID, String(process.pid));
    recordDepsInstallPending(install, "npm error code EPERM");
    await boot();
    expect(h.npm).not.toHaveBeenCalled();
    expect(openNotices()).toEqual(["An update has not finished installing"]);
  });

  it("is not tried twice in the start that finished the update", async () => {
    h.recovery = "finished";
    recordDepsInstallPending(install, "npm error code EPERM");
    expect(await boot()).toBe("finished");
    expect(h.npm).not.toHaveBeenCalled();
    expect(openNotices()).toEqual(["An update has not finished installing"]);
  });
});
