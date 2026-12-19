import { describe, expect, it } from "vitest";
import { DRIVE_VOCABULARY_MAX, driveVocabulary, titleNames } from "./vocabulary.js";
import type { DesktopWindow } from "../tools/desktop-windows.js";

const win = (title: string): DesktopWindow => ({ id: title, title, minimized: false, handle: undefined });

describe("titleNames", () => {
  it("splits a title into the names in it", () => {
    expect(titleNames("(3) Shorts - YouTube - Google Chrome")).toEqual(["Shorts", "YouTube", "Google Chrome"]);
    expect(titleNames("notes.md — Visual Studio Code")).toEqual(["notes.md", "Visual Studio Code"]);
  });

  it("leaves out a headline, a bare number and an unsaved mark", () => {
    expect(titleNames("How I built a whole app in one weekend with no code - YouTube")).toEqual(["YouTube"]);
    expect(titleNames("42 | Document1 ● - Word")).toEqual(["Document1", "Word"]);
  });
});

describe("driveVocabulary", () => {
  it("puts the windows on screen first, then the apps, without repeats", async () => {
    const words = await driveVocabulary({
      windows: async () => [win("Shorts - YouTube - Google Chrome"), win("Claude")],
      apps: async () => ["Google Chrome", "qBittorrent", "claude", "Claude Code"],
    });
    expect(words).toEqual(["Shorts", "YouTube", "Google Chrome", "Claude", "qBittorrent", "Claude Code"]);
  });

  it("still lists the apps when the windows can't be read, and the reverse", async () => {
    expect(await driveVocabulary({ windows: async () => null, apps: async () => ["Trae"] })).toEqual(["Trae"]);
    expect(await driveVocabulary({ windows: () => Promise.reject(new Error("no grant")), apps: async () => ["Trae"] })).toEqual(["Trae"]);
    expect(await driveVocabulary({ windows: async () => [win("Discord")], apps: () => Promise.reject(new Error("unreadable")) })).toEqual(["Discord"]);
  });

  it("stops at the cap", async () => {
    const apps = Array.from({ length: DRIVE_VOCABULARY_MAX + 50 }, (_, i) => `App ${i}`);
    expect(await driveVocabulary({ windows: async () => [], apps: async () => apps })).toHaveLength(DRIVE_VOCABULARY_MAX);
  });
});
