// The sound a toast makes: the OS chime by default, none, or the user's own
// file, which is copied into the data dir and played by the main window. A
// sound that cannot play leaves the OS chime on rather than a silent toast.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as sound from "./notification-sound";

const hoisted = vi.hoisted(() => ({
  dir: "",
  settings: {} as Record<string, unknown>,
  win: null as null | { isDestroyed: () => boolean; webContents: { send: ReturnType<typeof import("vitest").vi.fn> } },
}));

vi.mock("./config", async () => {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");
  hoisted.dir = fs.mkdtempSync(path.join(os.tmpdir(), "lax-notif-sound-"));
  return { LAX_DIR: hoisted.dir };
});
vi.mock("./settings", () => ({
  getSetting: (k: string) => hoisted.settings[k],
  setSetting: (k: string, v: unknown) => { hoisted.settings[k] = v; },
}));
vi.mock("./window", () => ({ getMainWindow: () => hoisted.win }));


const pickDir = mkdtempSync(join(tmpdir(), "lax-notif-pick-"));
function picked(name: string, bytes = 16): string {
  const p = join(pickDir, name);
  writeFileSync(p, Buffer.alloc(bytes, 1));
  return p;
}

beforeEach(() => {
  hoisted.settings = { notificationSound: "system", notificationSoundFile: "" };
  hoisted.win = { isDestroyed: () => false, webContents: { send: vi.fn() } };
  rmSync(sound.SOUND_DIR, { recursive: true, force: true });
});
afterAll(() => {
  rmSync(hoisted.dir, { recursive: true, force: true });
  rmSync(pickDir, { recursive: true, force: true });
});

describe("notification sound file checks", () => {
  it("accepts the audio formats the window can play, whatever the case of the extension", () => {
    expect(sound.soundFileProblem("ding.mp3", 10)).toBeNull();
    expect(sound.soundFileProblem("Ding.WAV", 10)).toBeNull();
    expect(sound.soundMime("x.m4a")).toBe("audio/mp4");
  });
  it("refuses a file that is not sound, is empty, or is over the size cap", () => {
    expect(sound.soundFileProblem("notes.txt", 10)).toMatch(/not a sound file/);
    expect(sound.soundFileProblem("noext", 10)).toMatch(/not a sound file/);
    expect(sound.soundFileProblem("a.mp3", 0)).toMatch(/empty/);
    expect(sound.soundFileProblem("a.mp3", sound.MAX_SOUND_BYTES + 1)).toMatch(/over 5 MB/);
  });
});

describe("choosing a sound", () => {
  it("copies the picked file in, turns it on, and keeps only the latest one", () => {
    expect(sound.adoptSoundFile(picked("first.mp3"))).toEqual({ choice: "custom", fileName: "first.mp3" });
    expect(sound.adoptSoundFile(picked("second.wav"))).toEqual({ choice: "custom", fileName: "second.wav" });
    expect(readdirSync(sound.SOUND_DIR)).toEqual(["second.wav"]);
  });
  it("keeps the copy when the original is deleted", () => {
    const p = picked("gone.ogg");
    sound.adoptSoundFile(p);
    rmSync(p);
    expect(sound.notificationSoundState()).toEqual({ choice: "custom", fileName: "gone.ogg" });
  });
  it("throws the reason for a bad file and changes nothing", () => {
    expect(() => sound.adoptSoundFile(picked("readme.txt"))).toThrow(/not a sound file/);
    expect(hoisted.settings.notificationSound).toBe("system");
    expect(existsSync(join(sound.SOUND_DIR, "readme.txt"))).toBe(false);
  });
  it("will not switch to My sound before a file was picked, and rejects unknown choices", () => {
    expect(sound.setNotificationSoundChoice("custom").choice).toBe("system");
    expect(sound.setNotificationSoundChoice("loud").choice).toBe("system");
    expect(sound.setNotificationSoundChoice("none").choice).toBe("none");
  });
  it("reports the OS chime when the stored file has gone missing", () => {
    sound.adoptSoundFile(picked("lost.mp3"));
    rmSync(sound.SOUND_DIR, { recursive: true, force: true });
    expect(sound.notificationSoundState()).toEqual({ choice: "system", fileName: "" });
  });
});

describe("a toast's sound", () => {
  it("system: the OS chime plays and nothing is sent to the window", () => {
    expect(sound.takeOverToastSound()).toBe(false);
    expect(hoisted.win!.webContents.send).not.toHaveBeenCalled();
  });
  it("none: the toast is silent", () => {
    sound.setNotificationSoundChoice("none");
    expect(sound.takeOverToastSound()).toBe(true);
    expect(hoisted.win!.webContents.send).not.toHaveBeenCalled();
  });
  it("custom: the toast is silent and the window plays the file's bytes", () => {
    sound.adoptSoundFile(picked("mine.mp3", 32));
    expect(sound.takeOverToastSound()).toBe(true);
    const [channel, payload] = hoisted.win!.webContents.send.mock.calls[0];
    expect(channel).toBe(sound.PLAY_SOUND_CHANNEL);
    expect(payload.mime).toBe("audio/mpeg");
    expect(payload.data.length).toBe(32);
  });
  it("custom with no window to play it: the OS chime plays instead of nothing", () => {
    sound.adoptSoundFile(picked("mine.mp3"));
    hoisted.win = null;
    expect(sound.takeOverToastSound()).toBe(false);
  });
  it("custom whose file is gone: the OS chime plays", () => {
    sound.adoptSoundFile(picked("mine.mp3"));
    rmSync(sound.SOUND_DIR, { recursive: true, force: true });
    expect(sound.takeOverToastSound()).toBe(false);
  });
});

describe("preload player", () => {
  it("listens on the channel main sends to (the sandboxed preload cannot import the constant)", () => {
    const preload = readFileSync(join(__dirname, "preload.ts"), "utf-8");
    expect(preload).toContain(`ipcRenderer.on("${sound.PLAY_SOUND_CHANNEL}"`);
  });
});
