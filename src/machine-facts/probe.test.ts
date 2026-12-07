import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { parseSmartAppControl, probeMachineFacts, type ProbeRun } from "./probe.js";

/** A runner answering from a table keyed "file arg arg"; anything unlisted fails like a missing program. */
function fakeRun(table: Record<string, string>): ProbeRun & { calls: string[] } {
  const calls: string[] = [];
  const run = (async (file: string, args: string[]) => {
    const key = [file, ...args].join(" ");
    calls.push(key);
    return key in table ? { ok: true, out: table[key] } : { ok: false, out: "not recognized" };
  }) as ProbeRun & { calls: string[] };
  run.calls = calls;
  return run;
}

const SAC_KEY = "reg query HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy /v VerifiedAndReputablePolicyState";
const NOW = new Date("2026-12-06T12:00:00Z");

describe("parseSmartAppControl", () => {
  it("reads on, evaluation and off from the policy value", () => {
    const out = (v: string) => `HKEY_LOCAL_MACHINE\\...\\Policy\r\n    VerifiedAndReputablePolicyState    REG_DWORD    0x${v}\r\n`;
    expect(parseSmartAppControl(out("1"))).toBe("on");
    expect(parseSmartAppControl(out("2"))).toBe("evaluation");
    expect(parseSmartAppControl(out("0"))).toBe("off");
    expect(parseSmartAppControl("ERROR: The system was unable to find the specified registry key")).toBeUndefined();
  });
});

describe("probeMachineFacts", () => {
  it("on Windows: Smart App Control, not elevated, no git identity, tools found and missing", async () => {
    const run = fakeRun({
      [SAC_KEY]: "    VerifiedAndReputablePolicyState    REG_DWORD    0x1",
      "whoami /groups": "Mandatory Label\\Medium Mandatory Level  Label  S-1-16-8192",
      "git --version": "git version 2.47.1.windows.2",
      "git config --global user.name": "",
      "python --version": "Python 3.12.4",
      "java -version": 'openjdk version "17.0.12" 2024-07-16\nOpenJDK Runtime',
      "where python": `${homedir()}\\venvs\\hermes\\Scripts\\python.exe\r\nC:\\Python312\\python.exe`,
    });
    const f = await probeMachineFacts(run, "win32", { ANDROID_HOME: "C:/Android" }, NOW);
    expect(f).toMatchObject({
      at: NOW.toISOString(), platform: "win32", smartAppControl: "on", elevated: false,
      gitIdentity: "missing", androidSdk: true, pythonPath: "~/venvs/hermes/Scripts/python.exe",
    });
    expect(f.tools).toMatchObject({ git: "git version 2.47.1.windows.2", python: "Python 3.12.4", java: 'openjdk version "17.0.12" 2024-07-16', docker: null, gradle: null });
    expect(f.tools.node).toBe(process.version);
  });

  it("never stores the git name or email, only whether they are set", async () => {
    const run = fakeRun({
      "git --version": "git version 2.45.0",
      "git config --global user.name": "Somebody Private",
      "git config --global user.email": "private@example.com",
    });
    const f = await probeMachineFacts(run, "linux", {}, NOW);
    expect(f.gitIdentity).toBe("set");
    expect(JSON.stringify(f)).not.toMatch(/Somebody|private@/);
  });

  it("skips the Windows-only checks elsewhere and the identity check without git", async () => {
    const run = fakeRun({});
    const f = await probeMachineFacts(run, "darwin", {}, NOW);
    expect(f.smartAppControl).toBeUndefined();
    expect(f.elevated).toBeUndefined();
    expect(f.gitIdentity).toBeUndefined();
    expect(run.calls.some((c) => c.startsWith("reg ") || c.startsWith("whoami"))).toBe(false);
    expect(run.calls.some((c) => c.includes("config"))).toBe(false);
  });

  it("checks Gradle by presence, never by starting it", async () => {
    const run = fakeRun({ "which gradle": "/usr/bin/gradle" });
    const f = await probeMachineFacts(run, "linux", {}, NOW);
    expect(f.tools.gradle).toBe("installed");
    expect(run.calls.some((c) => c.startsWith("gradle"))).toBe(false);
  });
});
