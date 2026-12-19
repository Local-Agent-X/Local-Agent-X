import { describe, expect, it } from "vitest";
import { DRIVE_MODE_BRIEF, driveEffort, driveServiceTier, driveModeBrief, driveModeSection, driveToolNamesFor, isDriveSession } from "./index.js";
import { createSystemPromptBuilder } from "../context/system-prompt-builder.js";
import { PROVIDER_IDS } from "../providers/provider-ids.js";

describe("a drive chat", () => {
  it("is known by its id", () => {
    expect(isDriveSession("drive-1797565234438")).toBe(true);
    expect(isDriveSession("default")).toBe(false);
    expect(isDriveSession("chat-drive-1")).toBe(false);
    expect(isDriveSession(undefined)).toBe(false);
  });

  it("carries computer and the orb's tool, the orb's only while visuals are on; any other chat, nothing extra", () => {
    expect(driveToolNamesFor("drive-1")).toEqual(["computer", "voice_visual"]);
    expect(driveToolNamesFor("drive-1", false)).toEqual(["computer"]);
    expect(driveToolNamesFor("default")).toEqual([]);
  });

  it("thinks at most at low effort; any other chat as it was asked", () => {
    expect(driveEffort("drive-1", "high")).toBe("low");
    expect(driveEffort("drive-1", "minimal")).toBe("minimal");
    expect(driveEffort("default", "high")).toBe("high");
  });

  it("asks GPT on the ChatGPT plan for the priority tier; no other provider, and no other chat", () => {
    expect(driveServiceTier("drive-1", "codex")).toBe("priority");
    for (const provider of PROVIDER_IDS.filter((p) => p !== "codex")) expect(driveServiceTier("drive-1", provider)).toBeUndefined();
    expect(driveServiceTier("chat-1", "codex")).toBeUndefined();
    expect(driveServiceTier(undefined, "codex")).toBeUndefined();
  });

  it("carries only the sections no budget may shed, without the recall reflex", async () => {
    const base = "Preamble.\n\n## Identity\nWho.\n\n## How to work\nLong tuning.\n\n## Core rules\nRules.\n\n## Memory — relational\nRecall.";
    const build = (id: string) => createSystemPromptBuilder({ basePrompt: base, providerHint: "hint", sessionId: id, contextBlock: "Recalled fact." }).buildWithTelemetry();
    const drive = (await build("drive-1")).renderedSections.map((s) => s.id);
    const chat = (await build("default")).renderedSections.map((s) => s.id);
    expect(drive).toEqual(expect.arrayContaining(["core-identity/identity", "core-identity/core-rules", "agent-rules", "drive-mode", "runtime-context"]));
    for (const gone of ["core-identity/how-to-work", "core-identity/memory", "app-manifest", "context-block", "recall-reflex"]) expect(drive).not.toContain(gone);
    expect(chat).toEqual(expect.arrayContaining(["core-identity/how-to-work", "recall-reflex", "context-block"]));
  });

  it("has the drive brief in its system prompt, and only it", async () => {
    expect(driveModeSection("drive-1").shouldInclude?.()).toBe(true);
    expect(driveModeSection("default").shouldInclude?.()).toBe(false);
    const prompt = (id: string) => createSystemPromptBuilder({ basePrompt: "Base.", providerHint: "hint", sessionId: id }).build();
    expect(await prompt("drive-1")).toContain("## Handler mode");
    expect(await prompt("default")).not.toContain("## Handler mode");
  });

  it("asks for a short plain reply, and for the computer to be used", () => {
    expect(DRIVE_MODE_BRIEF).toMatch(/one short sentence/);
    expect(DRIVE_MODE_BRIEF).toMatch(/`computer`/);
    // The steps the brief saves: one action to open or reach an app, and the
    // orb's own tool for an emoji the reply's text cannot show.
    for (const named of ["`open_app`", "`switch_to`", "`wait`", "`voice_visual`"]) expect(DRIVE_MODE_BRIEF).toContain(named);
  });
});

describe("the brief's controls advice", () => {
  it("is in the brief on Windows and the Mac, where controls can be read", () => {
    for (const p of ["win32", "darwin"] as const) {
      expect(driveModeBrief(p)).toContain("`controls`");
      expect(driveModeBrief(p)).toContain("`look_controls: true`");
    }
  });

  it("is left out elsewhere, so the model is not sent to a blocked action", () => {
    expect(driveModeBrief("linux")).not.toContain("`controls`");
    expect(driveModeBrief("linux")).not.toContain("{{controls}}");
  });

  it("names the On Screen Now line everywhere", () => {
    for (const p of ["win32", "darwin"] as const) expect(driveModeBrief(p)).toContain("On Screen Now");
  });
});

describe("the brief on getting a step right", () => {
  it("sends a small target to zoom, and a failed step to another way before asking", () => {
    for (const p of ["win32", "darwin"] as const) {
      expect(driveModeBrief(p)).toContain("`zoom`");
      expect(driveModeBrief(p)).toMatch(/try another way yourself/);
    }
  });

  it("keeps coordinates out of what it says, and reaches a tab by name", () => {
    expect(DRIVE_MODE_BRIEF).toMatch(/never coordinates, pixel positions or tool names/);
    expect(DRIVE_MODE_BRIEF).toMatch(/a browser tab in any window/);
  });
});
