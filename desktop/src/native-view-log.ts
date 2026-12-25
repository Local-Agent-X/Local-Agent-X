/**
 * Local Agent X — a record of the native views stacked on the main window.
 *
 * The browser pane, the floating browser chat and the Android view are
 * WebContentsViews drawn ABOVE the app page. One that sits over the chat box
 * with stale bounds takes every click there while the page underneath looks
 * normal, and nothing recorded where those views were: an intermittent "the
 * chat box ignores clicks for 10-20 s" could not be told apart from a page
 * stall (which public/js/perf-longtask.js reports to server.log).
 *
 * Once a second this compares the main window's child views — order, bounds,
 * visibility, what each shows — and which web contents has keyboard focus,
 * and appends a line to <data dir>/logs/native-views.log only when that
 * changed. Main-process console output is not persisted in a packaged app,
 * so this writes its own file, rolled to .prev past 2 MB.
 */
import { webContents as allWebContents, type BrowserWindow, type View, type WebContents } from "electron";
import { appendFileSync, mkdirSync, renameSync, statSync } from "fs";
import { join } from "path";

import { logsDir } from "./contract/data-dir.js";

const POLL_MS = 1000;
const MAX_BYTES = 2 * 1024 * 1024;
const LOG_FILE = "native-views.log";

/** The schemes, besides http(s), a line may name. */
const NAMED_SCHEMES = new Set([
	"about", "blob", "chrome", "chrome-error", "chrome-extension", "data", "devtools",
	"file", "javascript", "mailto", "tel", "view-source", "ws", "wss",
]);

/** What a web contents shows: the path on the app's own origin, the host of
 *  another site, else the scheme. Never the query, which carries the operator
 *  token, and never a scheme that isn't in NAMED_SCHEMES: `user:password@host`
 *  parses with the user name as its scheme. Origins are compared for http(s)
 *  only: a blob's is that of the address inside it. */
export function describeUrl(url: string, appOrigin: string): string {
	try {
		const u = new URL(url);
		if (u.protocol === "http:" || u.protocol === "https:") {
			return u.origin === appOrigin ? `app${u.pathname}` : u.host;
		}
		const scheme = u.protocol.slice(0, -1);
		return NAMED_SCHEMES.has(scheme) ? scheme : "other";
	} catch {
		return "blank";
	}
}

export interface ViewFact {
	url: string;
	bounds: { x: number; y: number; width: number; height: number };
	visible: boolean;
	focused: boolean;
}

/** One line for the stack, bottom to top. A view that is visible with a
 *  non-zero area is marked LIVE: it is the one that takes clicks there. */
export function describeStack(main: { width: number; height: number; focus: string }, views: ViewFact[]): string {
	const parts = views.map((v, i) => {
		const b = v.bounds;
		const live = v.visible && b.width > 0 && b.height > 0;
		return `#${i} ${v.url} ${b.x},${b.y} ${b.width}x${b.height}${live ? " LIVE" : v.visible ? " visible-0area" : " hidden"}${v.focused ? " FOCUS" : ""}`;
	});
	return `window ${main.width}x${main.height} focus:${main.focus} views:${views.length}${parts.length ? ` | ${parts.join(" | ")}` : ""}`;
}

function contentsOf(view: View): WebContents | null {
	const wc = (view as View & { webContents?: WebContents }).webContents;
	return wc && !wc.isDestroyed() ? wc : null;
}

function snapshot(win: BrowserWindow): string {
	const appOrigin = (() => { try { return new URL(win.webContents.getURL()).origin; } catch { return ""; } })();
	const focusedWc = allWebContents.getFocusedWebContents();
	const views: ViewFact[] = win.contentView.children.map((view) => {
		const wc = contentsOf(view);
		return {
			url: wc ? describeUrl(wc.getURL(), appOrigin) : "view",
			bounds: view.getBounds(),
			visible: view.getVisible(),
			focused: !!wc && wc === focusedWc,
		};
	});
	const [width, height] = win.getContentSize();
	const focus = !win.isFocused() ? "other-app"
		: focusedWc === win.webContents ? "app-page"
		: views.some((v) => v.focused) ? "child-view" : "none";
	return describeStack({ width, height, focus }, views);
}

function append(line: string): void {
	try {
		const dir = logsDir();
		mkdirSync(dir, { recursive: true });
		const file = join(dir, LOG_FILE);
		try {
			if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.prev`);
		} catch { /* no file yet */ }
		appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`);
	} catch { /* a diagnostic never breaks the app */ }
}

/** Start logging changes to `win`'s native view stack; stops when it closes. */
export function startNativeViewLog(win: BrowserWindow): void {
	let last = "";
	append(`START pid=${process.pid}`);
	const timer = setInterval(() => {
		if (win.isDestroyed()) return;
		let line: string;
		try { line = snapshot(win); } catch (e) { line = `snapshot failed: ${(e as Error).message}`; }
		if (line === last) return;
		last = line;
		append(line);
	}, POLL_MS);
	timer.unref?.();
	win.on("closed", () => clearInterval(timer));
}
