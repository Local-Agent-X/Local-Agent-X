import { describe, expect, it } from "vitest";
import { DRIVE_MODE_BRIEF, driveModeSection, driveToolNamesFor, isDriveSession } from "./index.js";
import { createSystemPromptBuilder } from "../context/system-prompt-builder.js";

describe("a drive chat", () => {
  it("is known by its id", () => {
    expect(isDriveSession("drive-1797565234438")).toBe(true);
    expect(isDriveSession("default")).toBe(false);
    expect(isDriveSession("chat-drive-1")).toBe(false);
    expect(isDriveSession(undefined)).toBe(false);
  });

  it("carries every tool whose row shows the desktop, and nothing that shows another screen", () => {
    const tools = driveToolNamesFor("drive-1");
    expect(tools).toEqual(expect.arrayContaining(["computer", "screen_capture"]));
    expect(tools).not.toContain("browser");
    expect(tools).not.toContain("android");
    expect(driveToolNamesFor("default")).toEqual([]);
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
  });
});
