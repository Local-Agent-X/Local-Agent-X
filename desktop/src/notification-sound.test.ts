// The sound a toast makes: the OS chime by default, none, the user's own
// sounds (up to 10, copied into the data dir, one at random), or the theme's.
// The main window plays them. A sound that cannot play leaves the OS chime on
// rather than a silent toast.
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
  hoisted.settings = { notificationSound: "system", notificationSoundFiles: [] };
  hoisted.win = { isDestroyed: () => false, webContents: { send: vi.fn() } };
  rmSync(sound.SOUND_DIR, { recursive: true, force: true });
  sound.themeChanged({ name: "", sounds: 0 });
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

describe("choosing sounds", () => {
  it("adds several at once beside the ones already there, and turns them on", () => {
    expect(sound.addSoundFiles([picked("first.mp3")]).fileNames).toEqual(["first.mp3"]);
    const state = sound.addSoundFiles([picked("second.wav"), picked("third.ogg")]);
    expect(state).toMatchObject({ choice: "custom", fileNames: ["first.mp3", "second.wav", "third.ogg"], max: 10 });
    expect(readdirSync(sound.SOUND_DIR).sort()).toEqual(["first.mp3", "second.wav", "third.ogg"]);
  });
  it("replaces a sound of the same name instead of adding it twice", () => {
    sound.addSoundFiles([picked("ding.mp3", 8)]);
    expect(sound.addSoundFiles([picked("ding.mp3", 24)]).fileNames).toEqual(["ding.mp3"]);
    expect(readFileSync(join(sound.SOUND_DIR, "ding.mp3")).length).toBe(24);
  });
  it("keeps up to ten, adds what fits and says what was left out", () => {
    const many = Array.from({ length: 12 }, (_, i) => picked(`s${i}.mp3`));
    const state = sound.addSoundFiles(many);
    expect(state.fileNames).toHaveLength(sound.MAX_SOUNDS);
    expect(state.error).toMatch(/2 more did not fit: you can have up to 10 sounds/);
  });
  it("adds the good files and names a bad one, changing nothing for it", () => {
    const state = sound.addSoundFiles([picked("readme.txt"), picked("ok.mp3")]);
    expect(state.fileNames).toEqual(["ok.mp3"]);
    expect(state.error).toMatch(/readme\.txt: That is not a sound file/);
    expect(existsSync(join(sound.SOUND_DIR, "readme.txt"))).toBe(false);
  });
  it("removes one, and with none left the system sound plays again", () => {
    sound.addSoundFiles([picked("a.mp3"), picked("b.mp3")]);
    expect(sound.removeSoundFile("a.mp3").fileNames).toEqual(["b.mp3"]);
    expect(existsSync(join(sound.SOUND_DIR, "a.mp3"))).toBe(false);
    expect(sound.removeSoundFile("b.mp3")).toMatchObject({ choice: "system", fileNames: [] });
  });
  it("keeps the copies when the originals are deleted", () => {
    const p = picked("gone.ogg");
    sound.addSoundFiles([p]);
    rmSync(p);
    expect(sound.notificationSoundState()).toMatchObject({ choice: "custom", fileNames: ["gone.ogg"] });
  });
  it("will not switch to My sounds before one was added, and rejects unknown choices", () => {
    expect(sound.setNotificationSoundChoice("custom").choice).toBe("system");
    expect(sound.setNotificationSoundChoice("loud").choice).toBe("system");
    expect(sound.setNotificationSoundChoice("none").choice).toBe("none");
  });
  it("reports the system sound when the stored files have gone missing", () => {
    sound.addSoundFiles([picked("lost.mp3")]);
    rmSync(sound.SOUND_DIR, { recursive: true, force: true });
    expect(sound.notificationSoundState()).toMatchObject({ choice: "system", fileNames: [] });
  });
});

describe("pickSoundIndex", () => {
  it("never plays the same sound twice in a row when there is another", () => {
    let last = -1;
    for (let n = 0; n < 200; n++) {
      const i = sound.pickSoundIndex(3);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(3);
      expect(i).not.toBe(last);
      last = i;
    }
  });
  it("reaches every sound", () => {
    const seen = new Set<number>();
    for (let n = 0; n < 200; n++) seen.add(sound.pickSoundIndex(4));
    expect([...seen].sort()).toEqual([0, 1, 2, 3]);
  });
  it("plays the only sound every time", () => {
    expect(sound.pickSoundIndex(1)).toBe(0);
    expect(sound.pickSoundIndex(1)).toBe(0);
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
  it("custom: the toast is silent and the window plays one of the files' bytes", () => {
    sound.addSoundFiles([picked("mine.mp3", 32), picked("other.wav", 48)]);
    expect(sound.takeOverToastSound()).toBe(true);
    const [channel, payload] = hoisted.win!.webContents.send.mock.calls[0];
    expect(channel).toBe(sound.PLAY_SOUND_CHANNEL);
    expect([["audio/mpeg", 32], ["audio/wav", 48]]).toContainEqual([payload.mime, payload.data.length]);
  });
  it("custom with no window to play it: the OS chime plays instead of nothing", () => {
    sound.addSoundFiles([picked("mine.mp3")]);
    hoisted.win = null;
    expect(sound.takeOverToastSound()).toBe(false);
  });
  it("custom whose files are gone: the OS chime plays", () => {
    sound.addSoundFiles([picked("mine.mp3")]);
    rmSync(sound.SOUND_DIR, { recursive: true, force: true });
    expect(sound.takeOverToastSound()).toBe(false);
  });
  it("theme: the window is asked to play one of the theme's sounds by its place in the list", () => {
    sound.themeChanged({ name: "Arcade", sounds: 4 });
    expect(sound.setNotificationSoundChoice("theme")).toMatchObject({ choice: "theme", themeName: "Arcade", themeSounds: 4 });
    expect(sound.takeOverToastSound()).toBe(true);
    const [channel, payload] = hoisted.win!.webContents.send.mock.calls[0];
    expect(channel).toBe(sound.PLAY_THEME_SOUND_CHANNEL);
    expect(payload.index).toBeGreaterThanOrEqual(0);
    expect(payload.index).toBeLessThan(4);
  });
  it("theme whose theme has no sounds: the OS chime plays, and the choice is kept for the next theme", () => {
    sound.setNotificationSoundChoice("theme");
    expect(hoisted.settings.notificationSound).toBe("theme");
    expect(sound.notificationSoundState().choice).toBe("system");
    expect(sound.takeOverToastSound()).toBe(false);
    sound.themeChanged({ name: "Arcade", sounds: 2 });
    expect(sound.notificationSoundState().choice).toBe("theme");
  });
  it("takes the theme's count as the window says it, bounded", () => {
    expect(sound.themeChanged({ name: "x", sounds: 999 }).themeSounds).toBe(sound.MAX_SOUNDS);
    expect(sound.themeChanged({ name: "x", sounds: -1 }).themeSounds).toBe(0);
    expect(sound.themeChanged("nonsense").themeSounds).toBe(0);
  });
});

describe("preload player", () => {
  it("listens on the channels main sends to (the sandboxed preload cannot import the constants)", () => {
    const preload = readFileSync(join(__dirname, "preload.ts"), "utf-8");
    expect(preload).toContain(`ipcRenderer.on("${sound.PLAY_SOUND_CHANNEL}"`);
    expect(preload).toContain(`ipcRenderer.on("${sound.PLAY_THEME_SOUND_CHANNEL}"`);
  });
});
