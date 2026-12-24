/**
 * The verdict on a downloaded update: which gate failures reject it, which
 * later steps then never run, and what is cleaned up on every way out.
 *
 * Every step that would start a process, open a socket or create a directory
 * junction is a recording stand-in with no path to the real module, so nothing
 * here installs, builds, links or boots anything. Only the deletes are real,
 * and the stand-in in front of them refuses a path outside this file's own
 * temp root.
 */
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

type Call = [step: string, ...args: unknown[]];

const h = vi.hoisted(() => {
  const pass = (detail: string) => ({ ok: true, skipped: false, durationMs: 1, detail });
  const freshAnswers = () => ({
    npm: { ok: true, durationMs: 7, stdout: "", stderr: "" } as { ok: boolean; durationMs: number; stdout: string; stderr: string },
    npmFailsIn: null as string | null,
    build: () => pass("server build passed"),
    desktopBuild: () => ({ ok: true, detail: "desktop tsc passed" }),
    bind: () => pass("bound"),
    smoke: () => pass("smoke passed"),
    probe: null as unknown,
    probeDataDir: null as string | null,
    stuck: [] as string[],
  });
  return { root: "", calls: [] as unknown[][], freshAnswers, answers: freshAnswers() };
});

vi.mock("./self-edit/sandbox-gates.js", () => ({
  SKIPPED_GATE: { ok: false, skipped: true, durationMs: 0, detail: "skipped (earlier gate failed)" },
  BUILD_TIMEOUT_MS: 600_000,
  gateFailureDetail: (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`.trim(),
  runNpmAt: async (cwd: string, args: string[]) => {
    h.calls.push(["npm", cwd, args]);
    return cwd === h.answers.npmFailsIn ? { ...h.answers.npm, ok: false, stderr: "npm error ERESOLVE" } : h.answers.npm;
  },
  gateBuildAtAsync: async (dir: string, _signal: unknown, script: string) => {
    h.calls.push(["build", dir, script]);
    return h.answers.build();
  },
  gateBindAt: async (dir: string, port: number, token: string) => {
    h.calls.push(["bind", dir, port, token]);
    return { result: h.answers.bind(), proc: h.answers.probe, dataDir: h.answers.probeDataDir };
  },
  gateSmoke: async (port: number, token: string) => {
    h.calls.push(["smoke", port, token]);
    return h.answers.smoke();
  },
  killProbe: async (proc: unknown) => { h.calls.push(["killProbe", proc]); },
}));
vi.mock("./agency/worktree.js", () => ({
  runDesktopTscBuildAsync: async (dir: string) => {
    h.calls.push(["desktopBuild", dir]);
    return h.answers.desktopBuild();
  },
}));
vi.mock("./agency/worktree-junctions.js", () => ({
  linkDirectoryInto: async (source: string, target: string) => { h.calls.push(["link", source, target]); },
  unlinkSharedJunctions: async (dir: string) => {
    h.calls.push(["unlink", dir]);
    return h.answers.stuck;
  },
}));
vi.mock("./self-edit/sandbox-naming.js", () => ({ pickProbePort: async () => 7123 }));
vi.mock("./update-progress.js", () => ({ updateStep: () => {}, recordBuildDuration: () => {} }));
vi.mock("./util/remove-tree.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./util/remove-tree.js")>();
  return {
    removeTreeRetrying: async (path: string, onGiveUp: (reason: string) => void) => {
      if (!h.root || !resolve(path).startsWith(h.root + sep)) throw new Error(`refusing to delete outside the test root: ${path}`);
      h.calls.push(["remove", path]);
      return real.removeTreeRetrying(path, onGiveUp);
    },
  };
});

const { validateExtractedUpdate } = await import("./update-extracted-validation.js");

const root = resolve(mkdtempSync(join(tmpdir(), "lax-extracted-validation-")));
h.root = root;
afterAll(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const PROBE = { pid: -1 } as ChildProcess;
let caseNumber = 0;
let extract = "";
let install = "";
let probeDataDir = "";

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeManifests(dir: string, version: string, dependency = "1.0.0"): void {
  put(join(dir, "package.json"), JSON.stringify({ name: "x", version, dependencies: { dep: "^1.0.0" } }));
  put(join(dir, "package-lock.json"), JSON.stringify({
    name: "x", version, packages: { "": { version }, "node_modules/dep": { version: dependency } },
  }));
}

const changeRootDeps = () => writeManifests(extract, "2.0.0", "1.1.0");
const changeDesktopDeps = () => writeManifests(join(extract, "desktop"), "2.0.0", "1.1.0");

/** Real, plain package folders where the junctions or `npm ci` would put them. */
function putPackages(): { root: string; desktop: string } {
  const markers = { root: join(extract, "node_modules", "marker.txt"), desktop: join(extract, "desktop", "node_modules", "marker.txt") };
  put(markers.root, "packages");
  put(markers.desktop, "packages");
  return markers;
}

const validate = () => validateExtractedUpdate(extract, install, "tok");
const callsTo = (step: string) => (h.calls as Call[]).filter(([name]) => name === step);
const GATES = ["npm", "build", "desktopBuild", "bind", "smoke"];
const gatesRun = () => (h.calls as Call[]).map(([name]) => name).filter((name) => GATES.includes(name));
const failed = (detail: string) => () => ({ ok: false, skipped: false, durationMs: 1, detail });
const SKIPPED = { ok: false, skipped: true };

beforeEach(() => {
  const dir = join(root, `case-${++caseNumber}`);
  extract = join(dir, "extract");
  install = join(dir, "install");
  probeDataDir = join(dir, "probe-data");
  // The normal update: a newer version with the same dependencies.
  writeManifests(install, "1.0.0");
  writeManifests(join(install, "desktop"), "1.0.0");
  writeManifests(extract, "2.0.0");
  writeManifests(join(extract, "desktop"), "2.0.0");
  put(join(install, "node_modules", "marker.txt"), "the install's packages");
  put(join(install, "desktop", "node_modules", "marker.txt"), "the install's packages");
  put(join(probeDataDir, "settings.json"), "{}");
  h.calls.length = 0;
  h.answers = h.freshAnswers();
  h.answers.probe = PROBE;
  h.answers.probeDataDir = probeDataDir;
});

/** Each gate's failure: how to cause it, what the verdict says, what ran up to it. */
const FAILURES = [
  { gate: "server build", arrange: () => { h.answers.build = failed("src/a.ts: error TS1005"); },
    detail: /^build gate failed: .*TS1005/, ran: ["build"],
    gates: { build: { ok: false, skipped: false }, bind: SKIPPED, smoke: SKIPPED } },
  { gate: "desktop build", arrange: () => { h.answers.desktopBuild = () => ({ ok: false, detail: "src/main.ts(3,7): error TS2322: Type" }); },
    detail: /^desktop build gate failed: .*TS2322/, ran: ["build", "desktopBuild"],
    gates: { build: { ok: false, skipped: false, detail: "src/main.ts(3,7): error TS2322: Type" }, bind: SKIPPED, smoke: SKIPPED } },
  { gate: "bind", arrange: () => { h.answers.bind = failed("exited with code 1"); },
    detail: /^bind gate failed: exited with code 1/, ran: ["build", "desktopBuild", "bind"],
    gates: { build: { ok: true }, bind: { ok: false, skipped: false }, smoke: SKIPPED } },
  { gate: "smoke", arrange: () => { h.answers.smoke = failed("POST /api/chat answered 500"); },
    detail: /^smoke gate failed: .*500/, ran: ["build", "desktopBuild", "bind", "smoke"],
    gates: { build: { ok: true }, bind: { ok: true }, smoke: { ok: false, skipped: false } } },
];

describe("the verdict on an extracted update", () => {
  it("accepts one that passes every gate, run in order on the extracted copy", async () => {
    const verdict = await validate();

    expect(verdict).toMatchObject({
      ok: true, detail: "all gates passed", depsChanged: false, desktopDepsChanged: false,
      gates: { deps: { ok: true, skipped: true }, build: { ok: true, skipped: false }, bind: { ok: true }, smoke: { ok: true } },
    });
    expect((h.calls as Call[]).filter(([name]) => GATES.includes(name))).toEqual([
      ["build", extract, "build:runtime"],
      ["desktopBuild", extract],
      ["bind", extract, 7123, "tok"],
      ["smoke", 7123, "tok"],
    ]);
  });

  it.each(FAILURES)("rejects one whose $gate gate fails, and runs nothing after it", async ({ arrange, detail, ran, gates }) => {
    arrange();
    const verdict = await validate();

    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toMatch(detail);
    expect(verdict.gates).toMatchObject({ deps: { ok: true }, ...gates });
    expect(gatesRun()).toEqual(ran);
  });

  it.each(FAILURES)("reports which dependencies changed when the $gate gate fails", async ({ arrange }) => {
    arrange();
    changeRootDeps();
    expect(await validate()).toMatchObject({ ok: false, depsChanged: true, desktopDepsChanged: false });

    writeManifests(extract, "2.0.0");
    changeDesktopDeps();
    expect(await validate()).toMatchObject({ ok: false, depsChanged: false, desktopDepsChanged: true });
  });
});

describe("dependencies of an extracted update", () => {
  it("links the install's packages into the extracted copy when only the version differs", async () => {
    const workspacePackage = join("packages", "one", "node_modules");
    mkdirSync(join(install, workspacePackage), { recursive: true });
    mkdirSync(join(install, "packages", "without-packages"), { recursive: true });

    const verdict = await validate();

    expect(verdict).toMatchObject({ ok: true, depsChanged: false, desktopDepsChanged: false });
    expect(callsTo("npm")).toEqual([]);
    // Source then target: the other way round points the install at the candidate.
    expect(callsTo("link")).toEqual([
      ["link", join(install, "node_modules"), join(extract, "node_modules")],
      ["link", join(install, workspacePackage), join(extract, workspacePackage)],
      ["link", join(install, "desktop", "node_modules"), join(extract, "desktop", "node_modules")],
    ]);
  });

  it("installs changed root dependencies in the extracted copy and links none of the install's", async () => {
    changeRootDeps();
    mkdirSync(join(install, "packages", "one", "node_modules"), { recursive: true });

    const verdict = await validate();

    expect(verdict).toMatchObject({ ok: true, depsChanged: true, desktopDepsChanged: false, gates: { deps: { ok: true, skipped: false, durationMs: 7 } } });
    expect(callsTo("npm")).toEqual([["npm", extract, ["ci"]]]);
    expect(callsTo("link")).toEqual([["link", join(install, "desktop", "node_modules"), join(extract, "desktop", "node_modules")]]);
    expect(gatesRun()).toEqual(["npm", "build", "desktopBuild", "bind", "smoke"]);
  });

  it("installs changed desktop dependencies in the extracted copy and links only the root's", async () => {
    changeDesktopDeps();

    const verdict = await validate();

    expect(verdict).toMatchObject({ ok: true, depsChanged: false, desktopDepsChanged: true });
    expect(callsTo("npm")).toEqual([["npm", join(extract, "desktop"), ["ci"]]]);
    expect(callsTo("link")).toEqual([["link", join(install, "node_modules"), join(extract, "node_modules")]]);
  });

  it("rejects the update when the root install fails, and runs nothing after it", async () => {
    changeRootDeps();
    changeDesktopDeps();
    h.answers.npmFailsIn = extract;

    const verdict = await validate();

    expect(verdict).toMatchObject({
      ok: false, depsChanged: true, desktopDepsChanged: true,
      gates: { deps: { ok: false, skipped: false }, build: SKIPPED, bind: SKIPPED, smoke: SKIPPED },
    });
    expect(verdict.detail).toMatch(/^deps gate failed: .*ERESOLVE/);
    expect(callsTo("npm")).toEqual([["npm", extract, ["ci"]]]);
    expect(gatesRun()).toEqual(["npm"]);
    expect(callsTo("link")).toEqual([]);
  });

  it("rejects the update when the desktop install fails, and builds nothing", async () => {
    changeDesktopDeps();
    h.answers.npmFailsIn = join(extract, "desktop");

    const verdict = await validate();

    expect(verdict).toMatchObject({
      ok: false, depsChanged: false, desktopDepsChanged: true,
      gates: { build: SKIPPED, bind: SKIPPED, smoke: SKIPPED },
    });
    expect(verdict.detail).toMatch(/^desktop deps gate failed: .*ERESOLVE/);
    expect(gatesRun()).toEqual(["npm"]);
  });
});

describe("clean-up after validating an extracted update", () => {
  const throws = (step: string) => (): never => { throw new Error(`${step} blew up`); };
  /** `probe`: whether the bind gate had handed over a probe by then. */
  const EXITS = [
    { exit: "every gate passes", arrange: () => {}, probe: true, error: null },
    { exit: "the root install fails", arrange: () => { changeRootDeps(); h.answers.npmFailsIn = extract; }, probe: false, error: null },
    { exit: "the desktop install fails", arrange: () => { changeDesktopDeps(); h.answers.npmFailsIn = join(extract, "desktop"); }, probe: false, error: null },
    ...FAILURES.map(({ gate, arrange, ran }) => ({ exit: `the ${gate} gate fails`, arrange, probe: ran.includes("bind"), error: null })),
    { exit: "the server build throws", arrange: () => { h.answers.build = throws("build"); }, probe: false, error: "build blew up" },
    { exit: "the desktop build throws", arrange: () => { h.answers.desktopBuild = throws("desktop build"); }, probe: false, error: "desktop build blew up" },
    { exit: "the bind gate throws", arrange: () => { h.answers.bind = throws("bind"); }, probe: false, error: "bind blew up" },
    { exit: "the smoke gate throws", arrange: () => { h.answers.smoke = throws("smoke"); }, probe: true, error: "smoke blew up" },
  ];

  /** Runs to the end; a gate that throws must reject, not turn into a verdict. */
  async function finish(error: string | null): Promise<void> {
    if (error) await expect(validate()).rejects.toThrow(error);
    else await validate();
  }

  const cleanUpCalls = () => (h.calls as Call[]).filter(([name]) => ["killProbe", "unlink", "remove"].includes(name));
  const probeCleanUp = (probe: boolean): Call[] =>
    probe ? [["killProbe", PROBE], ["remove", probeDataDir]] : [["killProbe", null]];

  function expectInstallUntouched(): void {
    for (const dir of [install, join(install, "desktop")]) {
      expect(readFileSync(join(dir, "node_modules", "marker.txt"), "utf-8")).toBe("the install's packages");
    }
  }

  it.each(EXITS)("stops the probe, unlinks, then removes the extracted packages when $exit", async ({ arrange, probe, error }) => {
    const markers = putPackages();
    arrange();
    await finish(error);

    expect(cleanUpCalls()).toEqual([
      ...probeCleanUp(probe),
      ["unlink", extract],
      ["remove", join(extract, "node_modules")],
      ["remove", join(extract, "desktop", "node_modules")],
    ]);
    expect(existsSync(dirname(markers.root))).toBe(false);
    expect(existsSync(dirname(markers.desktop))).toBe(false);
    expect(existsSync(probeDataDir)).toBe(!probe);
    expectInstallUntouched();
  });

  // Removing through a junction that is still live deletes the install's packages.
  it.each(EXITS)("removes no packages while a junction is still live when $exit", async ({ arrange, probe, error }) => {
    const markers = putPackages();
    h.answers.stuck = [join(extract, "node_modules")];
    arrange();
    await finish(error);

    expect(cleanUpCalls()).toEqual([...probeCleanUp(probe), ["unlink", extract]]);
    expect(readFileSync(markers.root, "utf-8")).toBe("packages");
    expect(readFileSync(markers.desktop, "utf-8")).toBe("packages");
    expectInstallUntouched();
  });
});
