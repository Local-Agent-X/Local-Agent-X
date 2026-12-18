import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { DRIVE_ORB_SURFACE, isDriveTurn, noteMessageSurface, resetTurnSurfaces, startTurnSurface } from "./turn-surface.js";
import { driveSpeaksFor, driveToolNamesFor } from "./index.js";

beforeEach(() => resetTurnSurfaces());

describe("a drive chat's turn takes the surface of the message that started it", () => {
  it("from the orb: a drive turn, with its tools and no approval card", () => {
    noteMessageSurface("drive-1", DRIVE_ORB_SURFACE);
    startTurnSurface("drive-1");
    expect(isDriveTurn("drive-1")).toBe(true);
    expect(driveToolNamesFor("drive-1")).toEqual(["computer", "voice_visual"]);
    expect(driveSpeaksFor("drive-1", "computer")).toBe(true);
  });

  it("typed in Agent X's window: an ordinary turn, with nothing of drive mode's", () => {
    noteMessageSurface("drive-1", undefined);
    startTurnSurface("drive-1");
    expect(isDriveTurn("drive-1")).toBe(false);
    expect(driveToolNamesFor("drive-1")).toEqual([]);
    expect(driveSpeaksFor("drive-1", "computer")).toBe(false);
  });

  it("a message sent mid-turn does not change the turn it lands in, only the next", () => {
    noteMessageSurface("drive-1", DRIVE_ORB_SURFACE);
    startTurnSurface("drive-1");
    noteMessageSurface("drive-1", undefined); // typed while the orb's turn runs
    expect(isDriveTurn("drive-1")).toBe(true);
    startTurnSurface("drive-1");
    expect(isDriveTurn("drive-1")).toBe(false);
  });

  it("with no message noted, a drive chat stays a drive turn; any other chat never is one", () => {
    expect(isDriveTurn("drive-1")).toBe(true);
    noteMessageSurface("chat-abc", DRIVE_ORB_SURFACE);
    startTurnSurface("chat-abc");
    expect(isDriveTurn("chat-abc")).toBe(false);
  });
});

describe("the orb and the server agree on the tag", () => {
  it("the orb's messages carry DRIVE_ORB_SURFACE, and the chat socket notes it on both message frames", () => {
    const orb = readFileSync(new URL("../../public/js/drive-orb.js", import.meta.url), "utf8");
    expect(orb).toContain(`type: 'inject', sessionId, message: text, injectId, surface: '${DRIVE_ORB_SURFACE}'`);
    const router = readFileSync(new URL("../chat-ws/message-router.ts", import.meta.url), "utf8");
    expect(router.match(/noteMessageSurface\(sessionId, msg\.surface\)/g)?.length).toBe(2);
    const lifecycle = readFileSync(new URL("../server/lifecycle.ts", import.meta.url), "utf8");
    expect(lifecycle.indexOf("startTurnSurface(sessionId)")).toBeLessThan(lifecycle.indexOf("runQuickCommand(sessionId"));
  });
});
