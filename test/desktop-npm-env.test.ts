/**
 * The environment the desktop app's own npm runs with: the launch-time
 * reconcile (runStep) and the native-module rebuild. Both run scripts of every
 * installed package, so neither may inherit what the app holds.
 *
 * spawn is stood in, so nothing is installed or built.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Launch { command: string; args: string[]; env: NodeJS.ProcessEnv }
const h = vi.hoisted(() => ({ launches: [] as Launch[] }));

vi.mock("child_process", () => {
  const spawn = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    h.launches.push({ command, args, env: options.env ?? process.env });
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 0 });
    queueMicrotask(() => { child.emit("exit", 0); child.emit("close", 0); });
    return child;
  };
  const api = { spawn, execSync: () => { throw new Error("execSync must not be reached"); } };
  return { ...api, default: api };
});
vi.mock("../desktop/src/server-process", () => ({ buildAugmentedPath: () => "augmented-path" }));
vi.mock("../desktop/src/config", () => ({ getProjectRoot: () => "project-root" }));

const { runStep } = await import("../desktop/src/reconcile-build");
const { rebuildNativeModules } = await import("../desktop/src/native-rebuild");

const CREDENTIALS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "LAX_AUTH_TOKEN", "SOME_VENDOR_SECRET"];
const NEEDED: Record<string, string> = {
  HTTPS_PROXY: "http://proxy.invalid:8080", NODE_EXTRA_CA_CERTS: "planted-ca.pem", npm_config_registry: "https://registry.invalid/", APPDATA: "planted-appdata",
};

beforeEach(() => {
  h.launches = [];
  for (const name of CREDENTIALS) vi.stubEnv(name, "planted");
  for (const [name, value] of Object.entries(NEEDED)) vi.stubEnv(name, value);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("the desktop app's npm", () => {
  it.each([
    ["the launch-time reconcile", () => runStep("npm", ["install"], "project-root")],
    ["the native-module rebuild", () => rebuildNativeModules()],
  ])("%s gets no credential, and still finds its programs and the registry", async (_name, launch) => {
    await launch();

    expect(h.launches.map((l) => l.command)).toEqual(["npm"]);
    const { env } = h.launches[0];
    expect(CREDENTIALS.filter((name) => name in env)).toEqual([]);
    for (const [name, value] of Object.entries(NEEDED)) expect(env[name] === value, `${name} reaches npm`).toBe(true);
    expect(Object.entries(env).filter(([name]) => name.toUpperCase() === "PATH")).toEqual([["PATH", "augmented-path"]]);
  });
});
