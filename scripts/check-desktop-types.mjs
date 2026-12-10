#!/usr/bin/env node
/**
 * The desktop app (desktop/) compiles with its own tsconfig, test files
 * included, and the server's build never looks at it. Every launch of a
 * checkout whose desktop/src changed rebuilds it (desktop/src/reconcile.ts), and
 * a compile error there stops the app on "Update failed" with no server
 * running: on 2026-12-10 a desktop test using top-level await did that to every
 * checkout that pulled it. So `npm run build` (check:desktop-types) compiles
 * desktop/ the same way, without writing anything, before a change can land.
 *
 * It needs the desktop's dependencies. A checkout without them (a fresh git
 * worktree) says so and passes; the checkout you build before pushing has them,
 * and CI's rolling-source job compiles desktop/ before it publishes anything.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = join(fileURLToPath(new URL("..", import.meta.url)), "desktop");

if (!existsSync(join(desktop, "node_modules", "electron", "package.json"))) {
  console.log("[check:desktop-types] not run: desktop dependencies are not installed in this checkout (npm ci in desktop/).");
  process.exit(0);
}

const r = spawnSync("npx tsc --noEmit -p .", { cwd: desktop, stdio: "inherit", shell: true });
if (r.status !== 0) {
  console.error("[check:desktop-types] desktop/ does not compile. A launch that rebuilds it would stop with no server; fix the errors above.");
  process.exit(1);
}
console.log("[check:desktop-types] desktop/ compiles.");
