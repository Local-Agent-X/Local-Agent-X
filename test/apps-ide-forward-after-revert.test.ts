// @vitest-environment happy-dom
//
// The App IDE's Forward button walks back up through the snapshots that were
// already there when the user reverted, and gives the position up once a build
// lands after the revert.
//
// Runs the real shared-escape.js and apps-ide-snapshots.js. fetch answers as
// src/routes/apps-snapshots.ts does: the newest five by timestamp, and a revert
// that adds no snapshot, or a 404 { ok: false, restored: [], errors } for one
// that is gone. Turn numbers restart with each message the user sends, so
// only the timestamp orders snapshots.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const source = ["shared-escape.js", "apps-ide-snapshots.js"].map((f) => readFileSync(join(jsDir, f), "utf8")).join("\n");

type Snapshot = { turnIdx: number; ts: number; files: string[] };
type Page = Window & {
	ideToggleRevertMenu: () => void;
	ideForwardSnapshot: () => Promise<void>;
	openIdeApp: (id: string) => void;
};
const page = window as unknown as Page;

const snap = (turnIdx: number, ts = turnIdx * 1000): Snapshot => ({ turnIdx, ts, files: ["index.html"] });

let stored: Record<string, Snapshot[]>;
let missing: Set<number>;
let reverts: Array<{ app: string; turnIdx: number; ts: number }>;
const alerts = vi.fn();

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

async function server(url: string, init?: { method?: string; body?: string }) {
	const [, app, route] = /^\/api\/apps\/([^/]+)\/(snapshots|revert)$/.exec(url) ?? [];
	if (route === "snapshots") return reply(200, [...stored[app]].sort((a, b) => b.ts - a.ts).slice(0, 5));
	if (route !== "revert" || init?.method !== "POST") throw new Error(`unexpected request ${url}`);
	const { turnIdx, ts } = JSON.parse(init.body ?? "{}");
	reverts.push({ app, turnIdx, ts });
	if (missing.has(ts) || !stored[app].some((s) => s.turnIdx === turnIdx && s.ts === ts)) {
		return reply(404, { ok: false, restored: [], errors: [`Snapshot not found: ${turnIdx}-${ts}`] });
	}
	return reply(200, { ok: true, restored: ["index.html"], errors: [] });
}

const settle = () => new Promise((done) => setTimeout(done, 0));
const menu = () => document.getElementById("ide-revert-menu") as HTMLElement;
const forward = () => document.getElementById("ide-forward-btn") as HTMLButtonElement;
const sentTurns = () => reverts.map((r) => r.turnIdx);

async function openMenu(): Promise<void> {
	page.ideToggleRevertMenu();
	await settle();
}

// Opens the menu and clicks the row for a turn, through the row's own handler.
async function revertTo(turnIdx: number): Promise<void> {
	await openMenu();
	const row = [...menu().querySelectorAll(".ide-revert-item")].find((r) => r.textContent?.includes(`Turn ${turnIdx} `));
	new Function(row?.getAttribute("onclick") ?? "throw new Error('no such row')")();
	await settle();
}

// A disabled button takes no click, so a press counts only while it is enabled.
async function pressForward(): Promise<void> {
	if (forward().disabled) return;
	await page.ideForwardSnapshot();
}

describe("the App IDE Forward button", () => {
	beforeEach(() => {
		stored = { demo: [1, 2, 3, 4, 5].map((n) => snap(n)), other: [] };
		missing = new Set();
		reverts = [];
		alerts.mockReset();
		document.body.innerHTML = '<button id="ide-revert-btn"></button><div id="ide-revert-menu" style="display:none"></div><button id="ide-forward-btn" disabled></button>';
		vi.stubGlobal("fetch", vi.fn(server));
		vi.stubGlobal("confirm", () => true);
		vi.stubGlobal("alert", alerts);
		new Function("API", "AUTH_TOKEN", "_ideAppId", `${source}\nwindow.openIdeApp = (id) => { _ideAppId = id; };`)("", "token", "demo");
	});
	afterEach(() => vi.unstubAllGlobals());

	it("restores each newer snapshot in turn after a revert and stops at the newest", async () => {
		await revertTo(3);
		expect(forward().disabled).toBe(false);
		await pressForward();
		expect(reverts.at(-1)).toEqual({ app: "demo", turnIdx: 4, ts: 4000 });
		expect(forward().disabled).toBe(false);
		await pressForward();
		expect(reverts.at(-1)).toEqual({ app: "demo", turnIdx: 5, ts: 5000 });
		expect(forward().disabled).toBe(true);
		expect(sentTurns()).toEqual([3, 4, 5]);
		expect(alerts).not.toHaveBeenCalled();
	});

	it("steps by time when the turn numbers restarted between messages", async () => {
		stored.demo = [snap(1, 1000), snap(6, 2000), snap(0, 3000), snap(2, 4000)];
		await revertTo(6);
		await pressForward();
		await pressForward();
		expect(sentTurns()).toEqual([6, 0, 2]);
		expect(forward().disabled).toBe(true);
	});

	it("keeps the position when the Revert menu is opened and closed", async () => {
		await revertTo(3);
		await openMenu();
		page.ideToggleRevertMenu();
		expect(menu().style.display).toBe("none");
		expect(forward().disabled).toBe(false);
		await pressForward();
		expect(sentTurns()).toEqual([3, 4]);
	});

	it.each([["a higher turn number", snap(6)], ["a turn number that restarted", snap(0, 6000)]])(
		"drops the position when a new build lands after the revert, with %s",
		async (_name, built) => {
			await revertTo(3);
			stored.demo.push(built);
			await pressForward();
			expect(sentTurns()).toEqual([3]);
			expect(forward().disabled).toBe(true);
		},
	);

	it("drops the position when the menu shows a build that landed after the revert", async () => {
		await revertTo(3);
		stored.demo.push(snap(6));
		await openMenu();
		expect(forward().disabled).toBe(true);
	});

	it("says so and stays where it is when the restore is refused", async () => {
		await revertTo(3);
		missing.add(4000);
		await pressForward();
		expect(alerts).toHaveBeenCalledWith("Restore failed: Snapshot not found: 4-4000");
		expect(forward().disabled).toBe(false);
		missing.clear();
		await pressForward();
		expect(sentTurns()).toEqual([3, 4, 4]);
	});

	it("never carries a position over to another app", async () => {
		stored.other = [snap(4, 4500), snap(1, 500)];
		await revertTo(3);
		page.openIdeApp("other");
		await pressForward();
		expect(sentTurns()).toEqual([3]);
		expect(forward().disabled).toBe(true);
	});

	it("stays disabled with no revert, and after a revert to the newest", async () => {
		await openMenu();
		expect(forward().disabled).toBe(true);
		await page.ideForwardSnapshot();
		expect(reverts).toEqual([]);
		page.ideToggleRevertMenu();
		await revertTo(5);
		expect(forward().disabled).toBe(true);
	});
});
