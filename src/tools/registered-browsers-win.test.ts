// Which programs are web browsers, by Windows' own record of them.
import { describe, expect, it } from "vitest";
import { isBrowserOf, isRegisteredBrowser } from "./registered-browsers-win.js";

const at = (command: string, storeApp = "") => [{ command, storeApp }];

describe("the program a browser's record names", () => {
  it("is matched by its whole path, whatever the case, quoted or not", () => {
    const program = "D:\\Some Place\\Odd Name.exe";
    expect(isBrowserOf(at('"D:\\some place\\odd name.exe" --single-argument %1'), program)).toBe(true);
    expect(isBrowserOf(at("D:\\Some Place\\Odd Name.exe -url %1"), program)).toBe(true);
    expect(isBrowserOf(at('"C:\\Elsewhere\\Odd Name.exe" %1'), program)).toBe(false);
    expect(isBrowserOf(at(""), program)).toBe(false);
  });

  it("is any program of the package, for one from the Store", () => {
    const record = at("", "Maker.Browser_n80bbvh6b1yt2!App");
    expect(isBrowserOf(record, "C:\\Program Files\\WindowsApps\\Maker.Browser_131.0.2.0_x64__n80bbvh6b1yt2\\VFS\\browser.exe")).toBe(true);
    expect(isBrowserOf(record, "C:\\Program Files\\WindowsApps\\Maker.Notes_131.0.2.0_x64__n80bbvh6b1yt2\\notes.exe")).toBe(false);
    expect(isBrowserOf(at('"C:\\x.exe"'), "C:\\Program Files\\WindowsApps\\Maker.Browser_1.0_x64__n80bbvh6b1yt2\\b.exe")).toBe(false);
  });

  it.runIf(process.platform === "win32")("is read from this computer: its own shell is no browser", () => {
    expect(isRegisteredBrowser(`${process.env.SystemRoot}\\explorer.exe`)).toBe(false);
    expect(isRegisteredBrowser("")).toBeNull();
  });

  it.runIf(process.platform !== "win32")("can't be told off Windows", () => {
    expect(isRegisteredBrowser("/usr/bin/anything")).toBeNull();
  });
});
