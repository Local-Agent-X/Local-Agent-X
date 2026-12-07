/**
 * Checks the facts about this computer that decide whether a plan can work
 * here, before a model commits to one. Each fact used to be learned only by
 * failing: a build compiled a native probe that Smart App Control will never
 * let run, then asked the owner about paid code signing (pc-lights,
 * 2026-12-06); seven builds failed 77 commits on a machine with no git
 * identity; a build skipped its Android compile believing the SDK missing.
 *
 * Every probe runs a program directly (no shell) under a short timeout and
 * reads only presence and versions: no user names, emails or file contents
 * leave this module. The runner is injected so tests drive every branch.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";

export type ProbeRun = (file: string, args: string[]) => Promise<{ ok: boolean; out: string }>;

export const runMachineCheck: ProbeRun = (file, args) => new Promise((resolve) => {
  execFile(file, args, { timeout: 8_000, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
    resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}` });
  });
});

export type SmartAppControl = "on" | "evaluation" | "off";
export type GitIdentity = "set" | "no-name" | "no-email" | "missing";

export interface ProbedFacts {
  /** When the probe ran (ISO). */
  at: string;
  platform: NodeJS.Platform;
  /** Windows only; absent when it could not be read. */
  smartAppControl?: SmartAppControl;
  /** Whether the server's account runs elevated (Windows only). */
  elevated?: boolean;
  /** The account's global git identity; absent when git is not installed. */
  gitIdentity?: GitIdentity;
  /** Program name â†’ first version line, or null when not found. */
  tools: Record<string, string | null>;
  /** Where a bare `python` resolves, home shortened to ~ (it is often a venv or a store alias). */
  pythonPath?: string | null;
  androidSdk: boolean;
}

/** Programs checked by their version flag. Gradle is checked by presence
 *  only: its version flag starts a JVM for seconds. */
const VERSIONED: ReadonlyArray<[name: string, args: string[]]> = [
  ["git", ["--version"]],
  ["python", ["--version"]],
  ["java", ["-version"]],
  ["adb", ["version"]],
  ["docker", ["--version"]],
  ["dotnet", ["--version"]],
  ["cargo", ["--version"]],
  ["go", ["version"]],
];
const PRESENCE_ONLY = ["gradle"];

function firstLine(out: string): string {
  return out.split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 80) ?? "";
}

/** `VerifiedAndReputablePolicyState` under the CI policy key: 0 off, 1 on, 2 evaluation. */
export function parseSmartAppControl(regOut: string): SmartAppControl | undefined {
  const m = /VerifiedAndReputablePolicyState\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(regOut);
  if (!m) return undefined;
  const v = parseInt(m[1], 16);
  return v === 1 ? "on" : v === 2 ? "evaluation" : v === 0 ? "off" : undefined;
}

async function probeSmartAppControl(run: ProbeRun): Promise<SmartAppControl | undefined> {
  const r = await run("reg", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy", "/v", "VerifiedAndReputablePolicyState"]);
  return r.ok ? parseSmartAppControl(r.out) : undefined;
}

async function probeElevated(run: ProbeRun): Promise<boolean | undefined> {
  const r = await run("whoami", ["/groups"]);
  // High (S-1-16-12288) or System integrity means elevated.
  return r.ok ? /S-1-16-(12288|16384)/.test(r.out) : undefined;
}

async function probeGitIdentity(run: ProbeRun): Promise<GitIdentity> {
  const [name, email] = await Promise.all([
    run("git", ["config", "--global", "user.name"]),
    run("git", ["config", "--global", "user.email"]),
  ]);
  const hasName = name.ok && name.out.trim() !== "";
  const hasEmail = email.ok && email.out.trim() !== "";
  return hasName && hasEmail ? "set" : hasName ? "no-email" : hasEmail ? "no-name" : "missing";
}

async function probePythonPath(run: ProbeRun, plat: NodeJS.Platform): Promise<string | null> {
  const r = await run(plat === "win32" ? "where" : "which", ["python"]);
  // Whole line: firstLine's cut is for version banners, and would clip a path.
  const path = r.ok ? r.out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "" : "";
  if (!path) return null;
  const home = homedir();
  return home && path.toLowerCase().startsWith(home.toLowerCase()) ? `~${path.slice(home.length)}`.replace(/\\/g, "/") : path.replace(/\\/g, "/");
}

export async function probeMachineFacts(
  run: ProbeRun = runMachineCheck,
  plat: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<ProbedFacts> {
  const tools: Record<string, string | null> = { node: process.version };
  const versioned = Promise.all(VERSIONED.map(async ([name, args]) => {
    const r = await run(name, args);
    tools[name] = r.ok ? firstLine(r.out) || "installed" : null;
  }));
  const present = Promise.all(PRESENCE_ONLY.map(async (name) => {
    const r = await run(plat === "win32" ? "where" : "which", [name]);
    tools[name] = r.ok && firstLine(r.out) ? "installed" : null;
  }));
  const [smartAppControl, elevated, pythonPath] = await Promise.all([
    plat === "win32" ? probeSmartAppControl(run) : Promise.resolve(undefined),
    plat === "win32" ? probeElevated(run) : Promise.resolve(undefined),
    probePythonPath(run, plat),
    versioned, present,
  ]);
  const facts: ProbedFacts = {
    at: now.toISOString(), platform: plat, tools, pythonPath,
    androidSdk: !!(env.ANDROID_HOME || env.ANDROID_SDK_ROOT),
  };
  if (smartAppControl) facts.smartAppControl = smartAppControl;
  if (elevated !== undefined) facts.elevated = elevated;
  if (tools.git) facts.gitIdentity = await probeGitIdentity(run);
  return facts;
}
