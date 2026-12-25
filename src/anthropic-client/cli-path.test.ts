/**
 * Asking npm where its global CLIs live, and asking a CLI for its version,
 * each take a second or more. Done with execSync from a request handler, that
 * is the whole server answering nothing meanwhile: on 2026-12-25 a sign-in
 * status poll shortly after start held the event loop for 2.5 s that way.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
// A synchronous child in a route was found three times in one day's stall
// profiles (sign-in status, twice; the voice sidecar's port lookup).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

type ExecCallback = (err: Error | null, stdout: string) => void;
const child = vi.hoisted(() => ({
  sync: [] as string[],
  asyncCalls: [] as Array<{ cmd: string; path: string; finish: ExecCallback }>,
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execSync: (cmd: string) => { child.sync.push(cmd); return Buffer.from("C:\\sync-prefix\n"); },
  exec: (cmd: string, opts: { env?: NodeJS.ProcessEnv }, finish: ExecCallback) => {
    child.asyncCalls.push({ cmd, path: opts.env?.PATH ?? "", finish });
  },
}));

import {
  cliVersionOutput,
  getNpmGlobalBin,
  npmAugmentedEnv,
  resetNpmAugmentedEnvCache,
  resolveNpmGlobalBin,
} from "./cli-path.js";

const binOf = (prefix: string): string => (process.platform === "win32" ? prefix : `${prefix}/bin`);
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  resetNpmAugmentedEnvCache();
  child.sync.length = 0;
  child.asyncCalls.length = 0;
});

describe("resolveNpmGlobalBin", () => {
  it("asks npm without a synchronous child, once for callers that overlap, and the answer serves the synchronous readers", async () => {
    const first = resolveNpmGlobalBin();
    const second = resolveNpmGlobalBin();
    expect(child.asyncCalls.map((c) => c.cmd)).toEqual(["npm config get prefix"]);
    child.asyncCalls[0].finish(null, "C:\\npm-prefix\n");

    expect(await first).toBe(binOf("C:\\npm-prefix"));
    expect(await second).toBe(binOf("C:\\npm-prefix"));
    expect(getNpmGlobalBin()).toBe(binOf("C:\\npm-prefix"));
    expect(npmAugmentedEnv().PATH?.startsWith(binOf("C:\\npm-prefix"))).toBe(true);
    await resolveNpmGlobalBin();
    expect(child.asyncCalls).toHaveLength(1);
    expect(child.sync).toEqual([]);
  });

  it("with npm missing, records that there is no such directory instead of asking again", async () => {
    const lookup = resolveNpmGlobalBin();
    child.asyncCalls[0].finish(new Error("npm: not found"), "");
    expect(await lookup).toBe("");
    expect(getNpmGlobalBin()).toBe("");
    expect(child.sync).toEqual([]);
  });

  it("a lookup begun before the cache was reset does not write its answer over the reset", async () => {
    const stale = resolveNpmGlobalBin();
    resetNpmAugmentedEnvCache(); // an install just moved the prefix
    const fresh = resolveNpmGlobalBin();
    expect(child.asyncCalls).toHaveLength(2);
    child.asyncCalls[1].finish(null, "C:\\new-prefix\n");
    child.asyncCalls[0].finish(null, "C:\\old-prefix\n");
    await stale;
    expect(await fresh).toBe(binOf("C:\\new-prefix"));
    expect(getNpmGlobalBin()).toBe(binOf("C:\\new-prefix"));
  });
});

describe("cliVersionOutput", () => {
  it("returns what the CLI printed, found through the npm global bin, with no synchronous child", async () => {
    const asked = cliVersionOutput("claude");
    child.asyncCalls[0].finish(null, "C:\\npm-prefix\n");
    await settle();
    expect(child.asyncCalls[1].cmd).toBe("claude --version");
    expect(child.asyncCalls[1].path.startsWith(binOf("C:\\npm-prefix"))).toBe(true);
    child.asyncCalls[1].finish(null, "2.1.116 (Claude Code)\n");
    expect(await asked).toBe("2.1.116 (Claude Code)");
    expect(child.sync).toEqual([]);
  });

  it("is null for a CLI that is not installed", async () => {
    const asked = cliVersionOutput("codex");
    child.asyncCalls[0].finish(null, "C:\\npm-prefix\n");
    await settle();
    child.asyncCalls[1].finish(new Error("'codex' is not recognized"), "");
    expect(await asked).toBeNull();
  });

  it("runs the CLI in the environment its caller builds, once the npm directory is known", async () => {
    const asked = cliVersionOutput("grok", () => ({ ...npmAugmentedEnv(), PATH: `GROK-BIN;${npmAugmentedEnv().PATH}` }));
    child.asyncCalls[0].finish(null, "C:\\npm-prefix\n");
    await settle();
    expect(child.asyncCalls[1].path.startsWith(`GROK-BIN;${binOf("C:\\npm-prefix")}`)).toBe(true);
    child.asyncCalls[1].finish(null, "grok 0.4.0\n");
    expect(await asked).toBe("grok 0.4.0");
    expect(child.sync).toEqual([]);
  });
});

// The class, not the three handlers it was found in: a route answers a
// request, and a synchronous child inside one stops every other request,
// stream and timer in the server until that child exits.
describe("route handlers start no synchronous child process", () => {
  // A file that must, with the reason: none does. Never add one to get a new
  // call past this test: use exec / execFile / spawn, or cliVersionOutput above.
  const RECORDED: Record<string, string> = {};
  const SYNC_CHILD = /\b(execSync|execFileSync|spawnSync)\b/;

  function sourcesUnder(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourcesUnder(path);
      return entry.name.endsWith(".ts") && !entry.name.includes(".test.") ? [path] : [];
    });
  }

  it("under src/routes", () => {
    const withSyncChild = sourcesUnder(join(process.cwd(), "src", "routes"))
      .filter((path) => SYNC_CHILD.test(readFileSync(path, "utf-8")))
      .map((path) => relative(process.cwd(), path).replace(/\\/g, "/"));
    expect(withSyncChild.sort()).toEqual(Object.keys(RECORDED).sort());
  });
});
