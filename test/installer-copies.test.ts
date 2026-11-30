import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { expectedCopy, INSTALLER_COPIES, installerCopyDrift } from "../scripts/check-installer-copies.mjs";

// The installer runs before anything is built, so it imports transpiled copies
// of the modules it shares with the server and the desktop app. One source
// each; a copy that drifts from it fails here and in `npm run build`.
describe("the installer's copies of shared modules", () => {
  it("each copy is exactly what its source transpiles to", () => {
    expect(installerCopyDrift()).toEqual([]);
  });

  it("each copy says where it comes from and imports only Node's modules and other copies", () => {
    for (const entry of INSTALLER_COPIES) {
      const copy = readFileSync(resolve(entry.copy), "utf-8");
      expect(copy.startsWith(`// GENERATED from ${entry.source} by scripts/check-installer-copies.mjs --sync. Do not edit.\n`)).toBe(true);
      for (const [, specifier] of copy.matchAll(/from "([^"]+)"/g)) {
        expect(specifier, `${entry.copy} imports ${specifier}`).toMatch(/^node:|^\.\/[a-z-]+\.mjs$/);
      }
    }
  });

  it("refuses a source that imports a sibling with no copy", () => {
    const entry = INSTALLER_COPIES[0]!;
    expect(() => expectedCopy(entry, () => 'import { x } from "./not-copied.js";\nexport const y = x;\n'))
      .toThrow(/imports \.\/not-copied\.js, which has no installer copy/);
  });
});
