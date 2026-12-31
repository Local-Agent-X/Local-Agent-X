/**
 * "Open file location" shows a file the app listed, and no other: the page
 * names it by the address it was served from, which resolves only inside the
 * folder that address is served from. The same mapping serves the file
 * (server/static-assets.ts), so the file shown is the file the picture came from.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { artifactFile, isOnDisk, isServedAddress, servedAddressFile } from "./artifact-location.js";
import { serveProtectedAssets } from "../server/static-assets.js";
import type { LAXConfig } from "../types.js";
import { MP4_START } from "../tools/shared/media-samples.test-helper.js";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-artifact-location-")));
const workspace = join(base, "workspace");
const dataDir = join(base, "data");
const uploads = join(dataDir, "uploads");
for (const dir of [join(workspace, "images"), join(workspace, "videos"), join(workspace, "photo private"), join(workspace, "apps", "habit", "spec"), uploads]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(join(workspace, "images", "f176f896-couple.jpg"), "image-bytes");
writeFileSync(join(workspace, "videos", "clip.mp4"), MP4_START);
writeFileSync(join(workspace, "photo private", "couple #1.jpg"), "x");
writeFileSync(join(workspace, "apps", "habit", "spec", "plan.md"), "x");
writeFileSync(join(uploads, "abc123.png"), "upload-bytes");
writeFileSync(join(base, "outside.txt"), "x");
afterAll(() => { rmSync(base, { recursive: true, force: true }); });

const places = { workspace, uploads };

describe("the file a served address names", () => {
  it("finds a picture, a video and an upload in the folder each is served from", () => {
    expect(servedAddressFile("/images/f176f896-couple.jpg", places)).toBe(join(workspace, "images", "f176f896-couple.jpg"));
    expect(servedAddressFile("/videos/clip.mp4", places)).toBe(join(workspace, "videos", "clip.mp4"));
    expect(servedAddressFile("/uploads/abc123.png", places)).toBe(join(uploads, "abc123.png"));
  });

  it("drops the token or signature a picture was fetched with", () => {
    expect(servedAddressFile("/images/f176f896-couple.jpg?token=secret", places)).toBe(join(workspace, "images", "f176f896-couple.jpg"));
    expect(servedAddressFile("/uploads/abc123.png?sig=abc#x", places)).toBe(join(uploads, "abc123.png"));
  });

  it("finds a workspace file by its /files/ address, as the address is encoded", () => {
    expect(servedAddressFile("/files/photo%20private/couple%20%231.jpg?ft=cap", places)).toBe(join(workspace, "photo private", "couple #1.jpg"));
  });

  it("never leaves the folder the address is served from", () => {
    expect(servedAddressFile("/images/../../outside.txt", places)).toBeNull();
    expect(servedAddressFile("/uploads/..%2F..%2Foutside.txt", places)).not.toBe(join(base, "outside.txt"));
    expect(servedAddressFile("/files/..%2Foutside.txt", places)).toBeNull();
    expect(servedAddressFile("/files/%E0%A4%A", places)).toBeNull();
    expect(servedAddressFile("/files/", places)).toBeNull();
  });

  it("takes nothing that is not one of this app's addresses", () => {
    for (const ref of [join(base, "outside.txt"), "C:\\Windows\\win.ini", "/etc/hosts", "https://example.com/images/a.png", "workspace/images/f176f896-couple.jpg", ""]) {
      expect(isServedAddress(ref)).toBe(false);
      expect(servedAddressFile(ref, places)).toBeNull();
    }
  });

  // One mapping: what the route serves for an address is what is shown for it.
  it("names the file the route serves for the same address", () => {
    const config = { authToken: "operator-token-for-test-0123456789abcdef", workspace } as LAXConfig;
    for (const address of ["/images/f176f896-couple.jpg", "/videos/clip.mp4", "/uploads/abc123.png"]) {
      const out = { status: 0, body: "" };
      const res = {
        writeHead(status: number) { out.status = status; return res; },
        setHeader() {},
        end(body?: unknown) { out.body = body === undefined ? "" : String(body); },
      } as unknown as ServerResponse;
      const req = { headers: { authorization: `Bearer ${config.authToken}` } } as IncomingMessage;
      expect(serveProtectedAssets("GET", new URL(address, "http://127.0.0.1:7007"), req, res, config, dataDir)).toBe(true);
      expect(out.status).toBe(200);
      expect(out.body).toBe(readFileSync(servedAddressFile(address, places)!, "utf8"));
    }
  });
});

describe("the file an artifact row names", () => {
  it("resolves a tool's path the way the tool did: in the workspace, or in the chat's project folder", () => {
    expect(artifactFile({ type: "image", ref: "workspace/photo private/couple #1.jpg" }, places)).toBe(join(workspace, "photo private", "couple #1.jpg"));
    expect(artifactFile({ type: "file", ref: "spec/plan.md", folder: join(workspace, "apps", "habit") }, places)).toBe(join(workspace, "apps", "habit", "spec", "plan.md"));
    expect(artifactFile({ type: "file", ref: join(base, "outside.txt") }, places)).toBe(join(base, "outside.txt"));
  });

  it("resolves a served copy to the file behind it", () => {
    expect(artifactFile({ type: "image", ref: "/images/f176f896-couple.jpg" }, places)).toBe(join(workspace, "images", "f176f896-couple.jpg"));
  });

  it("gives a link no file", () => {
    expect(artifactFile({ type: "link", ref: "https://example.com/page" }, places)).toBeNull();
    expect(artifactFile({ type: "file", ref: "https://example.com/report.pdf" }, places)).toBeNull();
  });
});

describe("whether a file is on disk", () => {
  it("is true for a file or folder that exists, and false for none", async () => {
    expect(await isOnDisk(join(workspace, "images", "f176f896-couple.jpg"))).toBe(true);
    expect(await isOnDisk(join(workspace, "images"))).toBe(true);
    expect(await isOnDisk(join(workspace, "images", "gone.jpg"))).toBe(false);
    expect(await isOnDisk(null)).toBe(false);
  });
});
