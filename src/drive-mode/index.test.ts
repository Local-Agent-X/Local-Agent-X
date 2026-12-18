import { describe, expect, it } from "vitest";
import { DRIVE_MODE_BRIEF, driveEffort, driveModeSection, driveToolNamesFor, isDriveSession } from "./index.js";
import { createSystemPromptBuilder } from "../context/system-prompt-builder.js";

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
    expect(await prompt("drive-1")).toContain("## Drive mode");
    expect(await prompt("default")).not.toContain("## Drive mode");
  });

  it("asks for a short plain reply, and for the computer to be used", () => {
    expect(DRIVE_MODE_BRIEF).toMatch(/one short sentence/);
    expect(DRIVE_MODE_BRIEF).toMatch(/`computer`/);
    // The steps the brief saves: one action to open or reach an app, and the
    // orb's own tool for an emoji the reply's text cannot show.
    for (const named of ["`open_app`", "`switch_to`", "`wait`", "`voice_visual`"]) expect(DRIVE_MODE_BRIEF).toContain(named);
  });
});
