// An image's label comes from its bytes. An edit provider returned JPEG bytes
// the tool called PNG; Claude refused the next step ("specified using the
// image/png media type, but the image appears to be a image/jpeg image") and
// the voice turn ended in silence (2026-12-16).
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageFileToDataUrl, okWithImage } from "./shared.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe("an image tool's result is labelled by its bytes", () => {
  it("JPEG bytes a caller called PNG go out as JPEG, on the model's copy and the chat's", () => {
    const r = okWithImage("done", { b64: JPEG.toString("base64"), path: "/x/out.png", question: "q", mime: "image/png" });
    expect(r._image?.mime).toBe("image/jpeg");
    expect((r as { _media?: { mime?: string } })._media?.mime).toBe("image/jpeg");
  });

  it("bytes it cannot place keep the caller's label, else PNG", () => {
    const junk = Buffer.from("not an image at all").toString("base64");
    expect(okWithImage("d", { b64: junk, path: "p", question: "q", mime: "image/webp" })._image?.mime).toBe("image/webp");
    expect(okWithImage("d", { b64: PNG.toString("base64"), path: "p", question: "q" })._image?.mime).toBe("image/png");
  });

  it("a file read back from disk is labelled by its bytes, not its extension", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-image-label-"));
    const file = join(dir, "sticker.png");
    writeFileSync(file, JPEG);
    expect((await imageFileToDataUrl(file)).startsWith("data:image/jpeg;base64,")).toBe(true);
  });
});
