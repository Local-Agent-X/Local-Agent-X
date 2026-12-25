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
});

afterEach(() => {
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
  ])("defers to the next launch on %s", async (_name, stderr) => {
    npmFails({ stderr });

    expect(await syncLiveDeps(installDir)).toEqual({ deferred: true });
    expect(runNpmAt).toHaveBeenCalledOnce();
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
