/**
 * What syncLiveDeps tells the update that called it when npm fails on the live
 * install: a Windows file lock resolves `{ deferred: true }` and the update is
 * confirmed; any other failure rejects, which is what makes the caller undo
 * the update. npm is stood in for the whole file: nothing here installs.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pendingDepsInstall } from "../src/desktop-contract/deps-install-pending.js";
import type { GateRun } from "../src/self-edit/sandbox-gates.js";

const runNpmAt = vi.hoisted(() => vi.fn<(cwd: string, args: string[]) => Promise<GateRun>>());
vi.mock("../src/self-edit/sandbox-gates.js", () => ({ runNpmAt }));

const { syncLiveDeps } = await import("../src/update-live-deps.js");

const ERESOLVE = [
  "npm error code ERESOLVE",
  "npm error ERESOLVE unable to resolve dependency tree",
  "npm error",
  "npm error Found: react@18.3.1",
  "npm error Could not resolve dependency:",
  'npm error peer react@"^19.0.0" from react-dom@19.0.0',
].join("\n");
const NOT_FOUND = [
  "npm error code E404",
  "npm error 404 Not Found - GET https://registry.npmjs.org/sqlite-vec-windows-x65 - Not found",
  "npm error 404  'sqlite-vec-windows-x65@0.1.6' is not in this registry.",
].join("\n");
const NO_DNS = [
  "npm error code ENOTFOUND",
  "npm error syscall getaddrinfo",
  "npm error errno ENOTFOUND",
  "npm error network request to https://registry.npmjs.org/ws failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org",
].join("\n");
const TIMED_OUT = [
  "npm error code ETIMEDOUT",
  "npm error errno ETIMEDOUT",
  "npm error network request to https://registry.npmjs.org/ws failed, reason: connect ETIMEDOUT 104.16.1.35:443",
].join("\n");
const UNLINK_REFUSED = [
  "npm error code EPERM",
  "npm error syscall unlink",
  "npm error errno -4048",
  "npm error Error: EPERM: operation not permitted, unlink 'C:\\Local Agent X\\node_modules\\sqlite-vec-windows-x64\\vec0.dll'",
].join("\n");
const BUSY = [
  "npm error code EBUSY",
  "npm error syscall rename",
  "npm error EBUSY: resource busy or locked, rename 'C:\\Local Agent X\\node_modules\\better-sqlite3'",
].join("\n");

/** What npm prints beside the real error when Windows will not let it tidy up. */
const CLEANUP_WARNINGS = [
  "npm warn cleanup Failed to remove some directories [",
  "npm warn cleanup   [",
  "npm warn cleanup     'C:\\\\Local Agent X\\\\node_modules\\\\sqlite-vec-windows-x64',",
  "npm warn cleanup     [Error: EPERM: operation not permitted, unlink 'C:\\Local Agent X\\node_modules\\sqlite-vec-windows-x64\\vec0.dll'] {",
  "npm warn cleanup       errno: -4048,",
  "npm warn cleanup       code: 'EPERM',",
  "npm warn cleanup       syscall: 'unlink',",
].join("\n");
const BLOCKED_BY_FIREWALL = [
  "npm error code EACCES",
  "npm error syscall connect",
  "npm error errno EACCES",
  "npm error network request to https://registry.npmjs.org/ws failed, reason: connect EACCES 104.16.1.35:443",
].join("\n");
const SCRIPT_FAILED = [
  "npm error code 1",
  "npm error path C:\\Local Agent X",
  "npm error command failed",
  "npm error command C:\\Windows\\system32\\cmd.exe /d /s /c node scripts/prebuild-dist.mjs",
  "npm error npm error code EPERM",
].join("\n");
const NO_PERMISSION = [
  "npm error code EACCES",
  "npm error syscall rename",
  "npm error path /opt/local-agent-x/node_modules/better-sqlite3",
  "npm error errno -13",
].join("\n");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
function onPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
}

let installDir = "";

function npmFails(output: { stdout?: string; stderr?: string }): void {
  runNpmAt.mockResolvedValue({ ok: false, durationMs: 1, stdout: "", stderr: "", ...output });
}

/** The message syncLiveDeps rejects with; fails when it resolves instead. */
async function rejection(): Promise<string> {
  const outcome = await syncLiveDeps(installDir).then(
    (value) => ({ resolved: value }),
    (error: unknown) => ({ error }),
  );
  expect(outcome).toEqual({ error: expect.any(Error) });
  return (outcome as { error: Error }).error.message;
}

beforeEach(() => {
  installDir = mkdtempSync(join(tmpdir(), "lax-live-deps-"));
  runNpmAt.mockReset();
  onPlatform("win32");
});

afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  const left = readdirSync(installDir);
  rmSync(installDir, { recursive: true, force: true });
  expect(left).toEqual([]);
});

describe("syncLiveDeps", () => {
  it("runs one incremental install in the install folder, leaving the lockfile alone", async () => {
    runNpmAt.mockResolvedValue({ ok: true, durationMs: 1, stdout: "added 2 packages, and changed 1 package in 4s", stderr: "" });

    expect(await syncLiveDeps(installDir)).toEqual({ deferred: false });
    expect(runNpmAt.mock.calls).toEqual([[installDir, ["install", "--no-save"]]]);
  });

  it.each([
    ["a dependency that does not resolve", ERESOLVE],
    ["a package the registry does not have", NOT_FOUND],
    ["a registry name that does not resolve", NO_DNS],
    ["a registry that does not answer", TIMED_OUT],
    ["a dependency that does not resolve, with Windows refusing the clean-up", `${CLEANUP_WARNINGS}\n${ERESOLVE}`],
    ["a package the registry does not have, with the clean-up refused after it", `${NOT_FOUND}\n${CLEANUP_WARNINGS}`],
    ["a firewall that refuses the connection", BLOCKED_BY_FIREWALL],
    ["an install script that failed", SCRIPT_FAILED],
    ["an old npm's real error beside a lock", "npm WARN cleanup EPERM: operation not permitted, unlink 'vec0.dll'\nnpm ERR! code ERESOLVE"],
  ])("rejects with npm's own text on %s", async (_name, stderr) => {
    npmFails({ stderr });

    expect(await rejection()).toBe(stderr);
    expect(runNpmAt).toHaveBeenCalledOnce();
  });

  it("rejects when npm fails without saying anything", async () => {
    npmFails({});

    expect(await rejection()).toBe("npm install failed");
  });

  it.each([
    ["a loaded native module Windows will not unlink", UNLINK_REFUSED],
    ["a package folder something holds open", BUSY],
    ["a lock whose clean-up was refused too", `${CLEANUP_WARNINGS}\n${UNLINK_REFUSED}`],
  ])("defers to the next launch on %s", async (_name, stderr) => {
    npmFails({ stderr });

    expect(await syncLiveDeps(installDir)).toEqual({ deferred: true });
    expect(runNpmAt).toHaveBeenCalledOnce();
  });

  it("keeps the folder on record as owing an install until one succeeds", async () => {
    expect(pendingDepsInstall(installDir)).toBeNull();
    npmFails({ stderr: `${CLEANUP_WARNINGS}\n${UNLINK_REFUSED}` });
    await syncLiveDeps(installDir);
    expect(pendingDepsInstall(installDir)).toMatchObject({ detail: "npm error code EPERM" });

    npmFails({ stderr: NOT_FOUND });
    await rejection();
    expect(pendingDepsInstall(installDir)).toMatchObject({ detail: "npm error code E404" });

    runNpmAt.mockResolvedValue({ ok: true, durationMs: 1, stdout: "", stderr: "" });
    await syncLiveDeps(installDir);
    expect(pendingDepsInstall(installDir)).toBeNull();
  });

  it("has the folder on record while npm runs, so a crash half-way is finished too", async () => {
    let during: unknown = null;
    runNpmAt.mockImplementation(async () => {
      during = pendingDepsInstall(installDir);
      return { ok: true, durationMs: 1, stdout: "", stderr: "" };
    });
    await syncLiveDeps(installDir);
    expect(during).toMatchObject({ detail: "the install did not finish" });
  });

  it.each(["linux", "darwin"] as const)("rejects on %s when this user may not write the install", async (platform) => {
    onPlatform(platform);
    npmFails({ stderr: NO_PERMISSION });

    expect(await rejection()).toBe(NO_PERMISSION);
  });

  it("judges the failure by stdout when stderr is empty", async () => {
    npmFails({ stdout: UNLINK_REFUSED });
    expect(await syncLiveDeps(installDir)).toEqual({ deferred: true });

    npmFails({ stdout: ERESOLVE });
    expect(await rejection()).toBe(ERESOLVE);
  });

  it("keeps the last 1500 characters of a long failure, where npm prints the cause", async () => {
    const warnings = Array.from({ length: 100 }, (_, i) => `npm warn deprecated old-package-${i}@1.0.0: no longer supported`).join("\n");
    npmFails({ stderr: `${warnings}\n${NOT_FOUND}` });

    const message = await rejection();
    expect(message).toHaveLength(1500);
    expect(message.endsWith(`\n${NOT_FOUND}`)).toBe(true);
  });
});
