/**
 * Refuse to start a dev server on a Vite with CVE-2026-140097: a crafted
 * request to the dev server runs code on this machine (an in-memory backdoor
 * that steals coding-assistant logins was seen in the wild, December 2026).
 *
 * The version is read from what npm installed or will install (node_modules,
 * then package-lock.json), never guessed from a package.json range: a model
 * hand-writing package.json reproduces the Vite versions it was trained on, so
 * a built app can carry any of them. An app with no Vite on disk is not judged.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The first fixed release per vulnerable line, from the advisory (GHSA-p4f5-76q4-ffq7).
 *  8.2 is taken at 8.2.6: sources disagree between 8.2.5 and 8.2.6, and the later one
 *  is fixed under either reading. Lines not listed (8.4 and later) were never affected. */
const FIXED_IN: Array<{ major: number; minor?: number; fixed: string }> = [
	{ major: 6, fixed: "6.4.6" },
	{ major: 7, fixed: "7.3.8" },
	{ major: 8, minor: 0, fixed: "8.1.7" },
	{ major: 8, minor: 1, fixed: "8.1.7" },
	{ major: 8, minor: 2, fixed: "8.2.6" },
	{ major: 8, minor: 3, fixed: "8.3.7" },
];

function parse(v: string): [number, number, number] | null {
	const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function below(a: [number, number, number], b: [number, number, number]): boolean {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
	return false;
}

/** The release that fixes `version`, or null when it is not affected. Vite 5 and
 *  older never got a fix: the nearest one is 6.4.6. */
export function viteFixFor(version: string): string | null {
	const v = parse(version);
	if (!v) return null;
	if (v[0] < 6) return "6.4.6";
	const line = FIXED_IN.find((l) => l.major === v[0] && (l.minor === undefined || l.minor === v[1]));
	if (!line) return null;
	return below(v, parse(line.fixed)!) ? line.fixed : null;
}

function installedVite(dir: string): string | null {
	try {
		const pkg = join(dir, "node_modules", "vite", "package.json");
		if (existsSync(pkg)) return String(JSON.parse(readFileSync(pkg, "utf-8")).version ?? "") || null;
		const lock = join(dir, "package-lock.json");
		if (existsSync(lock)) {
			const v = JSON.parse(readFileSync(lock, "utf-8"))?.packages?.["node_modules/vite"]?.version;
			if (typeof v === "string") return v;
		}
	} catch {
		// An unreadable or half-written file is not a version: judge nothing from it.
	}
	return null;
}

export interface VulnerableVite { dir: string; version: string; fix: string }

/** Every vulnerable Vite in the app dir and its direct subfolders (a client/ or
 *  web/ workspace keeps its own). */
export function findVulnerableVite(appDir: string): VulnerableVite[] {
	const dirs = [appDir];
	try {
		for (const e of readdirSync(appDir, { withFileTypes: true })) {
			if (e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith(".")) dirs.push(join(appDir, e.name));
		}
	} catch {
		// No app dir yet: nothing installed to judge.
	}
	const found: VulnerableVite[] = [];
	for (const dir of dirs) {
		const version = installedVite(dir);
		const fix = version ? viteFixFor(version) : null;
		if (version && fix) found.push({ dir, version, fix });
	}
	return found;
}

/** Why the dev server may not start, or null when no vulnerable Vite is on disk. */
export function viteAdvisoryRefusal(appDir: string): string | null {
	const found = findVulnerableVite(appDir);
	if (found.length === 0) return null;
	const lines = found.map((f) => `- ${f.dir}: Vite ${f.version}. Run \`npm install -D vite@^${f.fix}\` there${parse(f.version)![0] < 6 ? " (a major-version upgrade: Vite " + parse(f.version)![0] + " has no fix)" : ""}.`);
	return [
		"Not started: this app's Vite has CVE-2026-140097, an actively exploited flaw that lets a request to the dev server run code on this computer.",
		...lines,
		"Then start the dev server again.",
	].join("\n");
}
