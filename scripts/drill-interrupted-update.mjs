#!/usr/bin/env node
// Drill: what the startup screen shows while boot undoes an interrupted update.
//
// Copies an install (default: the checkout this script is in, which must be
// built) to a scratch folder, leaves an interrupted update transaction over
// every file of the copy, as a quit during the install step would, and prints
// how to launch the copy against its own data folder. Nothing touches the
// install it copies or the real ~/.lax.
//
//   node scripts/drill-interrupted-update.mjs [--from <install>] [--to <scratch>] [--files <n>]
//
// Then, with Local Agent X quit (the copy would otherwise meet the running
// app's single-instance lock), run the printed command and watch the splash:
// "Undoing an update that didn't finish — restoring N of M files", a moving
// bar, the time left, and no Repair offer while the count moves. Close the
// window part-way, launch again: the count starts near where it stopped, not
// at 0. After the undo, Settings → Updates says the last update was
// interrupted and undone.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const from = resolve(option("from", join(dirname(fileURLToPath(import.meta.url)), "..")));
const to = resolve(option("to", join(tmpdir(), `lax-drill-${Date.now()}`)));
const limit = Number(option("files", "0")) || Infinity;

if (!existsSync(join(from, "dist", "update-rollback.js"))) {
  console.error(`No built install at ${from} (dist/update-rollback.js missing): run npm run build there first.`);
  process.exit(1);
}
const install = join(to, "install");
const dataDir = join(to, "lax");
mkdirSync(dataDir, { recursive: true });

console.log(`Copying ${from} to ${install} …`);
if (process.platform === "win32") {
  // robocopy exits 1-7 on success.
  try { execFileSync("robocopy", [from, install, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/XD", "workspace", ".git"], { stdio: "inherit" }); }
  catch (error) { if (!(error.status > 0 && error.status < 8)) throw error; }
} else {
  execFileSync("rsync", ["-a", "--exclude", "workspace", "--exclude", ".git", `${from}/`, `${install}/`], { stdio: "inherit" });
}

const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (files.length >= limit) return;
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(full); continue; }
    files.push(relative(install, full));
  }
};
walk(install);

const { UpdateRollbackTransaction } = await import(pathToFileURL(join(install, "dist", "update-rollback.js")).href);
const target = "d".repeat(40);
console.log(`Leaving an interrupted update over ${files.length.toLocaleString("en-US")} files …`);
const started = Date.now();
await new UpdateRollbackTransaction(dataDir).begin(install, "c".repeat(40), target, files,
  (done, total) => { if (done % 1000 === 0 || done === total) process.stdout.write(`\r  backed up ${done} of ${total}`); });
console.log(`\n  done in ${Math.round((Date.now() - started) / 1000)} s`);

const desktop = join(install, "desktop");
const userData = join(to, "electron-user-data");
console.log(`
Ready. Quit Local Agent X, then launch the copy:
`);
if (process.platform === "win32") {
  console.log(`  $env:LAX_DATA_DIR = "${dataDir}"; Set-Location "${desktop}"; npx electron dist/main.js --user-data-dir="${userData}"`);
} else {
  console.log(`  cd "${desktop}" && LAX_DATA_DIR="${dataDir}" npx electron dist/main.js --user-data-dir="${userData}"`);
}
console.log(`
The server's own record of the undo is ${join(dataDir, "boot-status.json")} while it runs.
Delete ${to} when done.`);
