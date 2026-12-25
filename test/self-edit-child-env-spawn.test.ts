/**
 * The environment self_edit's child processes RECEIVE: the coding CLI
 * (surgeon.ts), the trial server and an update's npm (gateBind and runNpmAt in
 * sandbox-gates.ts).
 *
 * self-edit-child-env.test.ts covers the scrub as a function; this file covers
 * that the launch sites use it, by calling the real functions and reading
 * the `env` handed to spawn.
 *
 * These functions start real programs in the app, so nothing here may: every
 * child_process export is a stand-in, and process-tree-kill is stood in whole
 * because it reaches child_process through createRequire, which a module mock
 * does not cover.
 *
 * Failures name the planted variables only; the rest of the environment is the
 * machine's own and is never compared or printed.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Launch { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv }
interface SpawnOptions { cwd?: string; env?: NodeJS.ProcessEnv }

const seam = vi.hoisted(() => ({
  provider: "anthropic",
  worktree: "",
  /** What a spawned child's exitCode reads as: null is still running. */
  childExitCode: null as number | null,
  spawn: vi.fn(),
  execSync: vi.fn(),
  refused: vi.fn((what: string): never => { throw new Error(`${what} must not be reached in this test`); }),
}));

vi.mock("node:child_process", () => {
  const api = {
    spawn: seam.spawn,
    execSync: seam.execSync,
    exec: () => seam.refused("exec"),
    execFile: () => seam.refused("execFile"),
    execFileSync: () => seam.refused("execFileSync"),
    spawnSync: () => seam.refused("spawnSync"),
    fork: () => seam.refused("fork"),
  };
  return { ...api, default: api };
});
vi.mock("../src/process-tree-kill.js", () => ({ killProcessTree: () => seam.refused("killProcessTree") }));
vi.mock("../src/settings.js", () => ({ getSetting: (key: string) => (key === "provider" ? seam.provider : undefined) }));
vi.mock("../src/session/private-session.js", () => ({ refuseCloudModelSend: () => undefined }));
vi.mock("../src/self-edit/smoke-suite.js", () => ({ runSmokeAssertions: () => seam.refused("runSmokeAssertions") }));
vi.mock("../src/agency/worktree.js", () => ({
  getWorktreePath: () => seam.worktree,
  getMergeDeltaFiles: () => seam.refused("getMergeDeltaFiles"),
  isolateNodeModules: () => seam.refused("isolateNodeModules"),
  changedFilesTouchDeps: () => seam.refused("changedFilesTouchDeps"),
  stoppedWithoutFinishing: () => seam.refused("stoppedWithoutFinishing"),
}));

const { runSurgeon } = await import("../src/self-edit/surgeon.js");
const { gateBind, runNpmAt } = await import("../src/self-edit/sandbox-gates.js");

const { PROVIDERS } = await import("../src/providers/registry.js");

const fake = (name: string) => ["planted", "fake", name.toLowerCase()].join("-");

/** Credentials the server may hold that no self_edit child has a use for. */
const BYSTANDERS = [
  "GITHUB_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "STRIPE_SECRET_KEY",
  "LAX_AUTH_TOKEN", "SOME_RANDOM_SECRET",
];
const PROVIDER_AUTH = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY", "CODEX_API_KEY",
  "XAI_API_KEY", "GROK_API_KEY", "GROK_DEPLOYMENT_KEY",
  "GEMINI_API_KEY", "CEREBRAS_API_KEY", "OLLAMA_CLOUD_API_KEY", "CUSTOM_API_KEY",
];
const PLANTED_PATH = join(tmpdir(), "planted-path-entry");
const BASICS: Record<string, string> = { LANG: "planted_LANG", LC_ALL: "planted_LC_ALL", NODE_PATH: join(tmpdir(), "planted-node-path") };

const CLIS = [
  { provider: "anthropic", bin: "claude", promptVia: "stdin", ownAuth: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] },
  { provider: "codex", bin: "codex", promptVia: "stdin", ownAuth: ["OPENAI_API_KEY", "CODEX_API_KEY"] },
  { provider: "xai", bin: "grok", promptVia: "file", ownAuth: ["XAI_API_KEY", "GROK_API_KEY", "GROK_DEPLOYMENT_KEY"] },
];

/** What the provider setting can name beyond the three CLIs. The trial server
 *  boots on the setting as it is. */
const SETTINGS_WITHOUT_OWN_CLI = [
  { provider: "openai", ownAuth: ["OPENAI_API_KEY", "CODEX_API_KEY"] },
  { provider: "anthropic-api", ownAuth: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] },
  { provider: "gemini", ownAuth: ["GEMINI_API_KEY"] },
  { provider: "cerebras", ownAuth: ["CEREBRAS_API_KEY"] },
  { provider: "ollama-cloud", ownAuth: ["OLLAMA_CLOUD_API_KEY"] },
  { provider: "custom", ownAuth: ["CUSTOM_API_KEY"] },
  { provider: "local", ownAuth: [] },
  { provider: "a-provider-nobody-knows", ownAuth: [] },
];

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { write: vi.fn(), end: vi.fn() };
  kill = vi.fn();
  pid = 0;
  exitCode = seam.childExitCode;
}

let launches: Launch[];
let children: FakeChild[];
let versionProbes: Launch[];
let serverDataDir: string;
const tempDirs: string[] = [];
const fetchStandIn = vi.fn(async () => { throw new Error("no network in this test"); });

const plantedNamesIn = (env: NodeJS.ProcessEnv, names: string[]) => names.filter((n) => env[n] === fake(n));

function expectScrubbed(env: NodeJS.ProcessEnv, bystanders: string[], ownAuth: string[]): void {
  expect(plantedNamesIn(env, bystanders)).toEqual([]);
  expect(plantedNamesIn(env, PROVIDER_AUTH)).toEqual(ownAuth);
  for (const [name, value] of Object.entries(BASICS)) expect(env[name] === value, `${name} reaches the child`).toBe(true);
  expect((env.PATH ?? "").includes(PLANTED_PATH), "PATH reaches the child").toBe(true);
}

beforeEach(() => {
  launches = [];
  children = [];
  versionProbes = [];
  seam.childExitCode = null;
  seam.refused.mockClear();
  fetchStandIn.mockClear();
  vi.stubGlobal("fetch", fetchStandIn);
  seam.spawn.mockReset().mockImplementation((command: string, args: string[], options: SpawnOptions) => {
    const child = new FakeChild();
    launches.push({ command, args, cwd: options.cwd, env: options.env ?? process.env });
    children.push(child);
    return child;
  });
  seam.execSync.mockReset().mockImplementation((command: string, options: SpawnOptions) => {
    if (command === "npm config get prefix") return Buffer.from(join(tmpdir(), "planted-npm-prefix"));
    if (/^(claude|codex|grok) --version$/.test(command)) {
      versionProbes.push({ command, args: [], env: options.env ?? process.env });
      return Buffer.from("1.0.0");
    }
    return seam.refused(`execSync(${command})`);
  });

  serverDataDir = mkdtempSync(join(tmpdir(), "lax-server-data-"));
  tempDirs.push(serverDataDir);
  seam.worktree = join(serverDataDir, "worktree");
  vi.stubEnv("LAX_DATA_DIR", serverDataDir);
  vi.stubEnv("PATH", PLANTED_PATH);
  for (const [name, value] of Object.entries(BASICS)) vi.stubEnv(name, value);
  for (const name of [...BYSTANDERS, ...PROVIDER_AUTH]) vi.stubEnv(name, fake(name));
});

afterEach(() => {
  // A case that failed before ending its child still gets its prompt file removed.
  for (const child of children) child.emit("close", 0);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the coding CLI self_edit launches", () => {
  const PROMPT = "planted prompt: rename one variable";

  it.each(CLIS)("$bin gets its own provider's auth and no other credential", async ({ provider, bin, promptVia, ownAuth }) => {
    seam.provider = provider;
    const run = runSurgeon(seam.worktree, PROMPT);

    expect(launches.map((l) => l.command)).toEqual([bin]);
    const { env, args, cwd } = launches[0];
    expect(cwd).toBe(seam.worktree);
    expectScrubbed(env, BYSTANDERS, ownAuth);
    expect(Object.values(env).some((v) => v?.includes(PROMPT)), "prompt in the environment").toBe(false);

    const promptFile = promptVia === "file" ? args[args.indexOf("--prompt-file") + 1] : null;
    if (promptFile) expect(readFileSync(promptFile, "utf-8")).toBe(PROMPT);
    else expect(children[0].stdin.write).toHaveBeenCalledWith(PROMPT);

    children[0].emit("close", 0);
    expect((await run).exitCode).toBe(0);
    if (promptFile) expect(existsSync(dirname(promptFile))).toBe(false);
    expect(seam.refused).not.toHaveBeenCalled();
  });

  it.each(CLIS)("the check that $bin is installed runs it with the same scrubbed environment", async ({ provider, bin, ownAuth }) => {
    seam.provider = provider;
    const run = runSurgeon(seam.worktree, PROMPT);
    children[0].emit("close", 0);
    await run;

    expect(versionProbes.map((p) => p.command)).toEqual([`${bin} --version`]);
    expectScrubbed(versionProbes[0].env, BYSTANDERS, ownAuth);
  });
});

describe("the trial server self_edit boots", () => {
  const PROBE_TOKEN = ["probe", "only", "token"].join("-");
  const PORT = 59_321;

  it("covers every provider there is", () => {
    const covered = [...CLIS, ...SETTINGS_WITHOUT_OWN_CLI].map((c) => c.provider);
    expect(Object.keys(PROVIDERS).filter((id) => !covered.includes(id))).toEqual([]);
  });

  it.each([...CLIS, ...SETTINGS_WITHOUT_OWN_CLI])("on $provider gets that provider's auth, the probe's own settings and no other credential", async ({ provider, ownAuth }) => {
    seam.provider = provider;
    // Already exited, so the bind loop returns before it polls the port.
    seam.childExitCode = 1;
    const { result, proc, dataDir } = await gateBind("probe-under-test", PORT, PROBE_TOKEN);
    if (dataDir) tempDirs.push(dataDir);

    expect(result.detail).toContain("probe exited (code 1) before binding");
    expect(proc).toBeNull();
    expect(launches.map((l) => [l.command, ...l.args])).toEqual([["npm", "start"]]);
    const { env, cwd } = launches[0];
    expect(cwd).toBe(seam.worktree);

    expectScrubbed(env, BYSTANDERS, ownAuth);
    expect(env.LAX_AUTH_TOKEN === PROBE_TOKEN, "LAX_AUTH_TOKEN is the probe's token").toBe(true);
    expect(env.LAX_PORT).toBe(String(PORT));
    expect(env.LAX_DISABLE_BACKGROUND_JOBS).toBe("1");
    expect(env.LAX_SELF_EDIT_PROBE).toBe("1");
    expect(env.LAX_PROBE_PARENT_PID).toBe(String(process.pid));

    expect(env.LAX_DATA_DIR).toBe(dataDir);
    expect(env.LAX_DATA_DIR).not.toBe(serverDataDir);
    expect(dirname(dataDir ?? "")).toBe(tmpdir());
    expect(basename(dataDir ?? "")).toMatch(/^lax-probe-/);

    expect(fetchStandIn).not.toHaveBeenCalled();
    expect(seam.refused).not.toHaveBeenCalled();
  });
});

describe("the npm an update installs with", () => {
  it("gets no credential at all, and what it needs to reach the registry", async () => {
    const REACH: Record<string, string> = {
      HTTPS_PROXY: "http://proxy.invalid:8080", NODE_EXTRA_CA_CERTS: join(tmpdir(), "planted-ca.pem"),
      npm_config_registry: "https://registry.invalid/",
    };
    for (const [name, value] of Object.entries(REACH)) vi.stubEnv(name, value);

    const run = runNpmAt(seam.worktree, ["ci"]);
    expect(launches.map((l) => [l.command, ...l.args])).toEqual([["npm", "ci"]]);
    const { env, cwd } = launches[0];
    children[0].emit("exit", 0);

    expect((await run).ok).toBe(true);
    expect(cwd).toBe(seam.worktree);
    expectScrubbed(env, BYSTANDERS, []);
    for (const [name, value] of Object.entries(REACH)) expect(env[name] === value, `${name} reaches npm`).toBe(true);
  });
});
