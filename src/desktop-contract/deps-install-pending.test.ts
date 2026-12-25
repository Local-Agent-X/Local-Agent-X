// The record of an install an update still owes a package folder: kept per
// folder, cleared by the install that succeeds, and never a reason not to boot.
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clearDepsInstallPending, pendingDepsInstall, recordDepsInstallPending } from "./deps-install-pending.js";

let root = "";
let install = "";
let desktop = "";
let file = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-deps-pending-"));
  install = join(root, "install");
  desktop = join(install, "desktop");
  mkdirSync(desktop, { recursive: true });
  file = join(root, "pending.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the pending dependency install record", () => {
  it("answers for the folder it was written for, however the path is spelled", () => {
    expect(pendingDepsInstall(install, file)).toBeNull();
    recordDepsInstallPending(install, "npm error code EPERM", file);

    expect(pendingDepsInstall(join(desktop, ".."), file)).toMatchObject({ detail: "npm error code EPERM", since: expect.any(String) });
    expect(pendingDepsInstall(`${install.replaceAll("\\", "/")}/`, file)).not.toBeNull();
    expect(pendingDepsInstall(desktop, file)).toBeNull();
  });

  it("clears one folder and leaves the other; the last one takes the file with it", () => {
    recordDepsInstallPending(install, "a", file);
    recordDepsInstallPending(desktop, "b", file);

    clearDepsInstallPending(install, file);
    expect(pendingDepsInstall(install, file)).toBeNull();
    expect(pendingDepsInstall(desktop, file)).toMatchObject({ detail: "b" });

    clearDepsInstallPending(desktop, file);
    expect(existsSync(file)).toBe(false);
    expect(() => clearDepsInstallPending(desktop, file)).not.toThrow();
  });

  it("keeps when it began across a second failure", () => {
    writeFileSync(file, JSON.stringify([{ dir: install, since: "2026-01-01T00:00:00.000Z", detail: "first" }]));
    recordDepsInstallPending(install, "second", file);
    expect(pendingDepsInstall(install, file)).toMatchObject({ since: "2026-01-01T00:00:00.000Z", detail: "second" });
  });

  it("drops an install that is no longer there", () => {
    recordDepsInstallPending(desktop, "b", file);
    rmSync(desktop, { recursive: true });
    expect(pendingDepsInstall(desktop, file)).toBeNull();
  });

  it.each(["{ not json", "null", "{}", '[null, 3, {"dir": 1}]'])("reads %j as nothing pending", (content) => {
    writeFileSync(file, content);
    expect(pendingDepsInstall(install, file)).toBeNull();
    recordDepsInstallPending(install, "again", file);
    expect(pendingDepsInstall(install, file)).toMatchObject({ detail: "again" });
  });
});
