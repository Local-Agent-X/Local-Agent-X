import { describe, expect, it } from "vitest";
import { isLocalPath } from "./local-path.js";

describe("isLocalPath", () => {
  it("is false for what is no full path", () => {
    for (const path of ["", "notes", "../up", "./x", "a\u0000b"]) expect(isLocalPath(path), path).toBe(false);
  });

  it.runIf(process.platform === "win32")("on Windows, is a drive in any spelling and never a server or a device", () => {
    for (const path of ["C:\\", "c:\\Users", "C:/Users/x", "C:\\a/b\\..\\c", "Z:\\share"]) expect(isLocalPath(path), path).toBe(true);
    for (const path of [
      "\\\\server\\share", "//server/share", "\\/server\\share", "/\\server/share", "\\\\server",
      "\\\\?\\UNC\\server\\share", "//?/UNC/server/share", "\\\\?\\C:\\Users", "\\\\.\\C:\\", "//./pipe/x", "C:", "C:notes",
    ]) expect(isLocalPath(path), path).toBe(false);
  });

  it.runIf(process.platform !== "win32")("elsewhere, is any full path", () => {
    for (const path of ["/", "/home/x", "//home/x"]) expect(isLocalPath(path), path).toBe(true);
  });
});
