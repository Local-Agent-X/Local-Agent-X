import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { drainInjects, pushInject, _resetInjectQueues } from "../agent-loop/inject-queue.js";
import { DRIVE_ORB_SURFACE, isDriveTurn, newestMessageFromOrb, noteMessageSurface, resetTurnSurfaces, startTurnSurface } from "./turn-surface.js";
import { driveSpeaksFor, driveToolNamesFor } from "./index.js";

beforeEach(() => { resetTurnSurfaces(); _resetInjectQueues(); });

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

  it("with no message noted, a drive chat stays a drive turn; any other chat is not one", () => {
    expect(isDriveTurn("drive-1")).toBe(true);
    startTurnSurface("chat-abc");
    expect(isDriveTurn("chat-abc")).toBe(false);
  });
});

describe("Handler mode continuing an ordinary chat", () => {
  const CHAT = "chat-abc";

  it("a turn the orb started is a drive turn until it ends", () => {
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    const end = startTurnSurface(CHAT);
    expect(driveToolNamesFor(CHAT)).toEqual(["computer", "voice_visual"]);
    expect(driveSpeaksFor(CHAT, "computer")).toBe(true);
    end();
    expect(isDriveTurn(CHAT)).toBe(false);
  });

  it("a turn the app starts afterwards is an ordinary one, though the orb spoke mid-turn before it", () => {
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    const end = startTurnSurface(CHAT);
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE); // steered, and read by that turn
    end();
    startTurnSurface(CHAT);
    expect(isDriveTurn(CHAT)).toBe(false);
  });

  it("orb words still queued when the turn ends start a drive turn of their own", () => {
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    const end = startTurnSurface(CHAT);
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    pushInject(CHAT, "and close it");
    end();
    drainInjects(CHAT);
    startTurnSurface(CHAT);
    expect(isDriveTurn(CHAT)).toBe(true);
  });

  it("a message typed in the window starts an ordinary turn", () => {
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    noteMessageSurface(CHAT, undefined);
    expect(newestMessageFromOrb(CHAT)).toBe(false);
    startTurnSurface(CHAT);
    expect(isDriveTurn(CHAT)).toBe(false);
  });

  it("a replaced turn ending late does not end the turn that replaced it", () => {
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    const endFirst = startTurnSurface(CHAT);
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    startTurnSurface(CHAT);
    endFirst();
    expect(isDriveTurn(CHAT)).toBe(true);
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
