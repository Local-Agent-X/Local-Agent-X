// The notification sound became a list (up to 10, one at random). A sound the
// user picked before keeps playing: the one file the old setting named is the
// list's first, and the old key is gone from the file once it is written.
import { readFileSync, rmSync } from "fs";
import { join } from "path";
import { afterAll, describe, expect, it, vi } from "vitest";
// vi.mock below is hoisted above this import, so ./settings reads the mocked config.
import { getSetting, setSetting } from "./settings";

const dir = vi.hoisted(() => ({ path: "" }));
vi.mock("./config", async () => {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  dir.path = fs.mkdtempSync(path.join(os.tmpdir(), "lax-desktop-settings-"));
  fs.writeFileSync(path.join(dir.path, "desktop-settings.json"), JSON.stringify({ notificationSound: "custom", notificationSoundFile: "ding.mp3" }));
  return { LAX_DIR: dir.path, DESKTOP_SETTINGS_PATH: path.join(dir.path, "desktop-settings.json") };
});

afterAll(() => rmSync(dir.path, { recursive: true, force: true }));

describe("desktop settings: the notification sound list", () => {
  it("makes the one sound picked before the list's first, and keeps it on", () => {
    expect(getSetting("notificationSoundFiles")).toEqual(["ding.mp3"]);
    expect(getSetting("notificationSound")).toBe("custom");
  });

  it("writes the list without the old key", () => {
    setSetting("notificationSound", "custom");
    const saved = JSON.parse(readFileSync(join(dir.path, "desktop-settings.json"), "utf-8"));
    expect(saved.notificationSoundFiles).toEqual(["ding.mp3"]);
    expect("notificationSoundFile" in saved).toBe(false);
  });
});
