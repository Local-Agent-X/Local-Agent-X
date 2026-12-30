import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runWithRetry } from "../scripts/ci-retry.mjs";

/**
 * Fetch Electron's program once, before any test file runs.
 *
 * `npm ci` installs the package without it; the first `require("electron")`
 * that finds it missing downloads and unpacks it. Test files run side by side,
 * so on a fresh checkout two of them unpacked into the same folder at once and
 * one failed with "Electron failed to install correctly" (CI, 2026-12-30).
 */
export default function installElectronOnce(): void {
	let folder: string;
	try { folder = dirname(createRequire(import.meta.url).resolve("electron/package.json")); }
	catch { return; } // No desktop packages here: the tests that need Electron say so themselves.
	const status = runWithRetry(["install Electron"], {
		// Exits at once when the program is already there.
		run: () => spawnSync(process.execPath, [join(folder, "install.js")], { stdio: "inherit" }).status ?? 1,
		sleep: (seconds: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000); },
		warn: (message: string) => console.warn(message),
	});
	if (status !== 0) throw new Error("Electron's program could not be downloaded, so the desktop tests cannot run.");
}
