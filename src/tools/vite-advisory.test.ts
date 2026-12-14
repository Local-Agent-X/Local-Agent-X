import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { viteFixFor, findVulnerableVite, viteAdvisoryRefusal } from "./vite-advisory.js";

describe("viteFixFor (CVE-2026-140097)", () => {
	it.each([
		["4.5.3", "6.4.6"], ["5.4.21", "6.4.6"], ["6.0.0", "6.4.6"], ["6.4.5", "6.4.6"],
		["7.3.1", "7.3.8"], ["8.0.4", "8.1.7"], ["8.1.5", "8.1.7"], ["8.2.1", "8.2.6"],
		["8.2.5", "8.2.6"], ["8.3.0", "8.3.7"], ["8.3.6", "8.3.7"],
	])("Vite %s is fixed by %s", (version, fix) => {
		expect(viteFixFor(version)).toBe(fix);
	});

	it.each(["6.4.6", "6.5.0", "7.3.8", "8.1.7", "8.2.6", "8.3.7", "8.3.8", "8.4.0", "9.0.0", "not-a-version"])(
		"Vite %s is not judged vulnerable", (version) => {
			expect(viteFixFor(version)).toBeNull();
		});
});

describe("findVulnerableVite / viteAdvisoryRefusal", () => {
	let dir: string;
	beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vite-advisory-")); });
	afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

	const installed = (at: string, version: string) => {
		mkdirSync(join(at, "node_modules", "vite"), { recursive: true });
		writeFileSync(join(at, "node_modules", "vite", "package.json"), JSON.stringify({ name: "vite", version }));
	};

	it("reads the installed version, ahead of the lockfile", () => {
		installed(dir, "8.3.8");
		writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/vite": { version: "8.3.0" } } }));
		expect(findVulnerableVite(dir)).toEqual([]);
	});

	it("reads the lockfile when nothing is installed yet", () => {
		writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/vite": { version: "8.3.0" } } }));
		expect(findVulnerableVite(dir)).toEqual([{ dir, version: "8.3.0", fix: "8.3.7" }]);
	});

	it("finds a vulnerable Vite in a workspace subfolder", () => {
		installed(join(dir, "client"), "5.4.21");
		const refusal = viteAdvisoryRefusal(dir);
		expect(refusal).toContain("CVE-2026-140097");
		expect(refusal).toContain("npm install -D vite@^6.4.6");
		expect(refusal).toContain("major-version upgrade");
	});

	it("judges nothing when no Vite is on disk, or the dir does not exist", () => {
		writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vite: "^5.0.0" } }));
		expect(viteAdvisoryRefusal(dir)).toBeNull();
		expect(viteAdvisoryRefusal(join(dir, "missing"))).toBeNull();
	});
});
