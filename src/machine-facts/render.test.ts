import { describe, expect, it } from "vitest";
import { renderMachineFacts, renderMachineFactsSince } from "./render.js";
import type { ProbedFacts } from "./probe.js";

const CLEAN: ProbedFacts = {
  at: "2026-12-06T12:00:00.000Z", platform: "win32", smartAppControl: "off", elevated: false, gitIdentity: "set",
  tools: { node: "v24.16.0", git: "git version 2.47.1", python: "Python 3.12.4", gradle: "installed" },
  pythonPath: "C:/Python312/python.exe", androidSdk: true,
};
const TRIPPY: ProbedFacts = {
  ...CLEAN, smartAppControl: "on", gitIdentity: "missing",
  tools: { ...CLEAN.tools, gradle: null }, pythonPath: "~/AppData/Local/hermes/venv/Scripts/python.exe",
};
const APP_CONTROL = {
  what: "Windows Application Control blocked a file the command loads", advice: "Use a signed runtime.",
  count: 2, firstSeen: "2026-11-25T00:00:00.000Z", lastSeen: "2026-12-06T18:21:06.000Z", example: "npm run check",
};

describe("renderMachineFacts", () => {
  // Every prompt that carries it pays for it: what is fine costs nothing.
  it("says nothing about a machine where nothing would trip a plan", () => {
    expect(renderMachineFacts({ seen: [] })).toBe("");
    expect(renderMachineFacts({ probed: CLEAN, seen: [] })).toBe("");
  });

  // The pc-lights build compiled a native probe, was blocked, and asked the
  // owner about paid code signing: the fact arrives with the way around it.
  it("gives each trap with what to do instead", () => {
    const text = renderMachineFacts({ probed: TRIPPY, seen: [] });
    expect(text.split("\n")[0]).toBe("## This machine");
    expect(text).toMatch(/Smart App Control is ON.*no\s+per-program exception.*no new native binary/s);
    expect(text).toMatch(/No git identity is set.*inside the project \(not --global\)/);
    expect(text).toContain("Bare `python` is ~/AppData/Local/hermes/venv/Scripts/python.exe");
    expect(text).toContain("use the project's Gradle wrapper");
  });

  it("stays small: no installed-tools inventory", () => {
    const text = renderMachineFacts({ probed: TRIPPY, seen: [APP_CONTROL] });
    expect(text).not.toMatch(/Installed|Not found|node 24/);
    expect(text.length).toBeLessThan(900);
  });

  it("lists what this machine has blocked before, with advice only when no probed line already gives it", () => {
    expect(renderMachineFacts({ seen: [APP_CONTROL] })).toBe(
      "## This machine\n- Blocked here before: Windows Application Control blocked a file the command loads (2×, last 2026-12-06, `npm run check`). Use a signed runtime.",
    );
    const withSac = renderMachineFacts({ probed: TRIPPY, seen: [APP_CONTROL] });
    expect(withSac).toContain("(2×, last 2026-12-06, `npm run check`).");
    expect(withSac).not.toContain("Use a signed runtime.");
  });
});

describe("renderMachineFactsSince", () => {
  // A chat froze its section before the first probe finished and never learned
  // Smart App Control was on (pc-lights, 2026-12-07).
  it("gives what the frozen section lacks, under its own heading", () => {
    const frozen = renderMachineFacts({ seen: [] });
    const text = renderMachineFactsSince({ probed: TRIPPY, seen: [APP_CONTROL] }, frozen);
    expect(text.split("\n")[0]).toBe("## This machine (learned since this chat began)");
    expect(text).toContain("Smart App Control is ON");
    expect(text).toContain("Blocked here before: Windows Application Control");
  });

  it("is empty when the frozen section already holds every fact", () => {
    const facts = { probed: TRIPPY, seen: [APP_CONTROL] };
    expect(renderMachineFactsSince(facts, renderMachineFacts(facts))).toBe("");
  });

  // Its text moves the prompt, so a known block seen again must not change it.
  it("adds nothing when a known block only repeats", () => {
    const frozen = renderMachineFacts({ probed: TRIPPY, seen: [APP_CONTROL] });
    const repeated = { ...APP_CONTROL, count: 9, lastSeen: "2026-12-07T09:00:00.000Z", example: "npm test" };
    expect(renderMachineFactsSince({ probed: TRIPPY, seen: [repeated] }, frozen)).toBe("");
  });

  it("gives only the new fact next to known ones", () => {
    const frozen = renderMachineFacts({ probed: TRIPPY, seen: [] });
    const text = renderMachineFactsSince({ probed: TRIPPY, seen: [APP_CONTROL] }, frozen);
    expect(text).toContain("Blocked here before: Windows Application Control");
    expect(text).not.toContain("Smart App Control is ON");
  });
});
