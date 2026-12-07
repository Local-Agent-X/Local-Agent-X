import { describe, expect, it } from "vitest";
import { renderMachineFacts } from "./render.js";
import type { ProbedFacts } from "./probe.js";

const PROBED: ProbedFacts = {
  at: "2026-12-06T12:00:00.000Z", platform: "win32", smartAppControl: "on", elevated: false, gitIdentity: "missing",
  tools: { node: "v24.16.0", git: "git version 2.47.1.windows.2", python: "Python 3.12.4", gradle: null, docker: null },
  pythonPath: "~/venvs/hermes/Scripts/python.exe", androidSdk: true,
};

describe("renderMachineFacts", () => {
  it("says nothing before anything is known", () => {
    expect(renderMachineFacts({ seen: [] })).toBe("");
  });

  // The pc-lights build compiled a native probe, was blocked, and asked the
  // owner about paid code signing: the fact must arrive with its implication.
  it("gives Smart App Control with what it rules out and the way around it", () => {
    const text = renderMachineFacts({ probed: PROBED, seen: [] });
    expect(text).toContain("## This machine");
    expect(text).toContain("Smart App Control is ON");
    expect(text).toMatch(/no per-program exception/);
    expect(text).toMatch(/already-signed runtime/);
    expect(text).toMatch(/change the approach/);
  });

  it("tells a missing git identity with the project-level fix that reaches the sandbox user", () => {
    const text = renderMachineFacts({ probed: PROBED, seen: [] });
    expect(text).toContain("git has no global user.name and user.email");
    expect(text).toContain("no `--global`");
  });

  it("lists tools by version, the missing ones, the python resolution and the Gradle wrapper", () => {
    const text = renderMachineFacts({ probed: PROBED, seen: [] });
    expect(text).toContain("Installed: node 24.16.0, git 2.47.1, python 3.12.4.");
    expect(text).toContain("Not found on PATH: gradle, docker.");
    expect(text).toContain("Bare `python` is ~/venvs/hermes/Scripts/python.exe");
    expect(text).toContain("use the project's Gradle wrapper");
    expect(text).toContain("without administrator rights");
  });

  it("leaves out what is fine", () => {
    const text = renderMachineFacts({ probed: { ...PROBED, smartAppControl: "off", gitIdentity: "set", elevated: true, androidSdk: false }, seen: [] });
    expect(text).not.toMatch(/Smart App Control|git has no|administrator|Android/);
  });

  it("lists what this machine has blocked before, with its advice, even before the first probe", () => {
    const text = renderMachineFacts({ seen: [{
      what: "Windows Application Control blocked a file the command loads", advice: "Use a signed runtime.",
      count: 3, firstSeen: "2026-11-25T00:00:00.000Z", lastSeen: "2026-12-06T18:21:06.000Z", example: "npm run check",
    }] });
    expect(text).toContain("Not checked yet.");
    expect(text).toContain("- Windows Application Control blocked a file the command loads: 3 times, last 2026-12-06 (`npm run check`). Use a signed runtime.");
  });
});
