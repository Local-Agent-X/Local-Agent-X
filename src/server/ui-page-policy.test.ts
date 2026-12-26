/**
 * What one of LAX's own pages may load is decided in one place: uiPageCsp in
 * app-serving-policy.ts, sent as the response header. It was written twice, the
 * header in static-assets.ts and a <meta> tag in app.html, and they disagreed
 * (the tag let pictures in from any https address, the header from none), while
 * neither named the origin workspace files are served from: a picture a chat
 * reply embedded by its workspace path drew as a broken image (2026-12-25).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { uiPageCsp } from "./app-serving-policy.js";

const PUBLIC = join(__dirname, "..", "..", "public");
const FILES_ORIGIN = "http://127.0.0.1:53991";

/** The sources of one directive of a policy. */
function sources(policy: string, directive: string): string[] {
  const found = policy.split(";").map((d) => d.trim().split(/\s+/)).find((d) => d[0] === directive);
  return found ? found.slice(1) : [];
}

describe("a UI page's Content-Security-Policy", () => {
  it("lets pictures in from the page's own origin and the files origin, and nowhere else", () => {
    const policy = uiPageCsp({ filesOrigin: FILES_ORIGIN, framable: false });
    expect(sources(policy, "img-src")).toEqual(["'self'", "data:", "blob:", FILES_ORIGIN]);
  });

  it("names that one listener, never a scheme or loopback at large", () => {
    const pictures = sources(uiPageCsp({ filesOrigin: FILES_ORIGIN, framable: false }), "img-src");
    for (const source of pictures) {
      expect(source, source).not.toMatch(/^(https?:|\*)$/);
      expect(source, source).not.toContain(":*");
    }
  });

  it("refuses framing for every page but the one settings frames", () => {
    expect(sources(uiPageCsp({ filesOrigin: FILES_ORIGIN, framable: false }), "frame-ancestors")).toEqual(["'none'"]);
    expect(sources(uiPageCsp({ filesOrigin: FILES_ORIGIN, framable: true }), "frame-ancestors")).toEqual(["'self'"]);
  });

  it("is written in the header alone: no page that draws chat replies carries a second one", () => {
    const pages = readdirSync(PUBLIC).filter((name) => name.endsWith(".html"));
    const drawsReplies = pages.filter((name) => /\/js\/shared-md\.js/.test(readFileSync(join(PUBLIC, name), "utf8")));
    expect(drawsReplies).toContain("app.html");
    for (const name of drawsReplies) {
      expect(readFileSync(join(PUBLIC, name), "utf8"), name).not.toMatch(/http-equiv=["']Content-Security-Policy["']/i);
    }
  });
});
