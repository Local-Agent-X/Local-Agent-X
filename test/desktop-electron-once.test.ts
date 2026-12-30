// Electron's program is downloaded by the first file that asks for it. Desktop
// test files run side by side, so on a fresh checkout two of them unpacked into
// one folder at once and one failed (CI, 2026-12-30). Driven through the real
// config and set-up, with a stand-in package whose unpacking refuses company.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-electron-once-"));
  const electron = join(root, "desktop", "node_modules", "electron");
  for (const dir of [electron, join(root, "scripts"), join(root, "desktop", "src")]) mkdirSync(dir, { recursive: true });
  for (const file of ["desktop/vitest.config.ts", "desktop/vitest.electron.ts", "scripts/ci-retry.mjs"]) copyFileSync(resolve(file), join(root, file));
  writeFileSync(join(electron, "package.json"), JSON.stringify({ name: "electron", version: "0.0.0", main: "index.js" }));
  writeFileSync(join(electron, "index.js"), `const { existsSync } = require("fs"), { spawnSync } = require("child_process"), { join } = require("path");
if (!existsSync(join(__dirname, "path.txt")) && spawnSync(process.execPath, [join(__dirname, "install.js")]).status !== 0) throw new Error("Electron failed to install correctly.");
module.exports = "electron";`);
  writeFileSync(join(electron, "install.js"), `const { appendFileSync, existsSync, mkdirSync, writeFileSync } = require("fs"), { join } = require("path");
if (existsSync(join(__dirname, "path.txt"))) process.exit(0);
appendFileSync(join(__dirname, "downloads.log"), "x");
mkdirSync(join(__dirname, "dist"));
setTimeout(() => writeFileSync(join(__dirname, "path.txt"), "electron"), 1500);`);
  for (const name of ["a", "b"]) {
    writeFileSync(join(root, "desktop", "src", `${name}.test.ts`), `import { createRequire } from "node:module";
import { expect, it } from "vitest";
it("has Electron", () => { expect(createRequire(import.meta.url)("electron")).toBe("electron"); });`);
  }
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it("downloads Electron once, before the desktop test files that need it run side by side", () => {
  const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
  // The copied config imports vitest/config; it is found from the real checkout.
  const config = join(root, "desktop", "vitest.config.ts");
  writeFileSync(config, readFileSync(config, "utf8").replace('"vitest/config"', JSON.stringify(join(dirname(vitest), "dist", "config.js").replaceAll("\\", "/"))));
  const run = spawnSync(process.execPath, [vitest, "run", "--config", config], { cwd: root, encoding: "utf8", timeout: 60_000 });
  expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  expect(readFileSync(join(root, "desktop", "node_modules", "electron", "downloads.log"), "utf8")).toBe("x");
}, 90_000);
