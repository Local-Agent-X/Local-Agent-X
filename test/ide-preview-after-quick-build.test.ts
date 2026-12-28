// @vitest-environment happy-dom
//
// A Quick build opens the App IDE with "Waiting for build" (a srcdoc) in the
// preview frame, and the preview shows the app once there is one. The IDE's page
// scripts are evaluated verbatim, in app.html's order; the build reaches them as
// chat-WS events and the app's file list. The frame loads nothing here, and the
// browser's rule that a srcdoc wins over src is not exercised: what is pinned is
// both attributes, the app's address with no srcdoc left beside it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");

const originOf = (app: string) => `http://${app}.test:51300`;

type Ide = {
	enterIdeView: (id: string, name: string, url: string | null, buildPrompt?: string) => void;
	exitIdeView: () => void;
	ideRestoreSession: () => boolean;
	ideRefreshPreview: () => void;
	_previewOriginOf: (surface: string) => string;
};

let ide: Ide;
let files: Record<string, string[]>;
let listFails: boolean;
let wsHandlers: Set<(e: { data: string }) => void>;
let listeners: Array<[string, EventListener]>;

const frame = () => document.getElementById("ide-preview-frame") as HTMLIFrameElement;
const quickBuild = (app: string) => ide.enterIdeView(app, app, null, `make me ${app}`);
/** Past the refresh debounce, and the requests behind it. */
const settle = () => vi.advanceTimersByTimeAsync(600);

async function agentEvent(app: string, event: Record<string, unknown>) {
	for (const handler of [...wsHandlers]) handler({ data: JSON.stringify({ type: "event", sessionId: `ide-${app}`, event }) });
	await settle();
}

function expectWaiting() {
	expect(frame().getAttribute("srcdoc")).toContain("Waiting for build");
	expect(frame().src).toBe("about:blank");
	expect(ide._previewOriginOf("ide")).toBe("");
}

function expectShown(app: string) {
	expect(frame().hasAttribute("srcdoc")).toBe(false);
	expect(frame().src).toBe(`${originOf(app)}/apps/${app}/index.html`);
	expect(ide._previewOriginOf("ide")).toBe(originOf(app));
}

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	document.body.innerHTML = `<div id="apps-ide"><div id="ide-chat-messages"></div><textarea id="ide-chat-input"></textarea>
		<div id="ide-status-bar"></div><div id="ide-file-tree"></div><iframe id="ide-preview-frame"></iframe></div>`;
	// The address is recorded, not fetched.
	const { happyDOM } = window as unknown as { happyDOM: { settings: Record<string, unknown> } };
	Object.assign(happyDOM.settings, { disableIframePageLoading: true });
	let src = "";
	Object.defineProperty(frame(), "src", { get: () => src, set: (v: string) => { src = v; } });

	files = {};
	listFails = false;
	wsHandlers = new Set();
	const chatWs = {
		readyState: WebSocket.OPEN, send: () => {},
		addEventListener: (_type: string, fn: (e: { data: string }) => void) => { wsHandlers.add(fn); },
		removeEventListener: (_type: string, fn: (e: { data: string }) => void) => { wsHandlers.delete(fn); },
	};
	listeners = [];
	const add = window.addEventListener.bind(window);
	const spy = vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener) => {
		listeners.push([type, fn]);
		add(type, fn);
	}) as typeof window.addEventListener);
	const scripts = ["shared-escape.js", "chat-tool-cards.js", "chat-helpers.js", "chat-uploads.js", "apps-ide-messaging.js", "apps-ide.js", "apps-ide-ws.js",
		"apps-ide-tools-files.js", "apps-ide-picker.js", "apps-ide-errors.js", "apps-ide-agents.js"];
	// GET /api/apps/<id>/files answers as routes/apps.ts does: 404 until the app has a folder.
	const fetchStub = async (url: string) => {
		const app = /^\/api\/apps\/([^/]+)\/files$/.exec(url)?.[1];
		if (app && listFails) throw new TypeError("Failed to fetch");
		const list = app ? files[app] : undefined;
		return list ? { ok: true, status: 200, json: async () => list } : { ok: false, status: 404, json: async () => ({}) };
	};
	ide = new Function(
		"chatWs", "API", "AUTH_TOKEN", "fetch", "apiFetch", "isLaxAppOrigin", "agentFrameTargetFor", "loadApps",
		"laxProviderRegistry", "laxProviderOptions", "laxProviderModels", "thinkingPhrase",
		`${scripts.map(read).join("\n")}
		return { enterIdeView, exitIdeView, ideRestoreSession, ideRefreshPreview, _previewOriginOf };`,
	)(
		chatWs, "", "", fetchStub, async () => ({ ok: false, json: async () => ({}) }),
		(origin: string) => origin.endsWith(".test:51300"),
		async (url: string) => ({ src: originOf(url.split("/")[2]) + url, ownOrigin: true }),
		() => {}, async () => ({}), () => [], () => ({}), () => "Working",
	) as Ide;
	spy.mockRestore();
});

afterEach(() => {
	ide.exitIdeView();
	for (const [type, fn] of listeners) window.removeEventListener(type, fn);
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the preview of a Quick build", () => {
	it("shows the app when the turn that built it ends, and after every later turn and refresh", async () => {
		quickBuild("beta");
		await settle();
		expectWaiting();

		files.beta = ["index.html"];
		await agentEvent("beta", { type: "done" });
		expectShown("beta");

		await agentEvent("beta", { type: "done" });
		expectShown("beta");
		ide.ideRefreshPreview();
		await settle();
		expectShown("beta");
	});

	it("shows the app as soon as a tool call has written its page", async () => {
		quickBuild("beta");
		files.beta = ["dist/index.html"];
		await agentEvent("beta", { type: "tool_end", toolName: "write", result: "ok" });
		expectShown("beta");
	});

	it("keeps waiting while the app has no page: before its folder, before its page, on Refresh, and after a turn that built nothing", async () => {
		quickBuild("beta");
		await agentEvent("beta", { type: "tool_end", toolName: "bash", result: "ok" });
		expectWaiting();
		files.beta = ["style.css"];
		await agentEvent("beta", { type: "tool_end", toolName: "write", result: "ok" });
		expectWaiting();
		ide.ideRefreshPreview();
		await settle();
		expectWaiting();
		await agentEvent("beta", { type: "done" });
		expectWaiting();
	});

	it("loads the app when its files cannot be listed at the end of the build", async () => {
		quickBuild("beta");
		listFails = true;
		await agentEvent("beta", { type: "done" });
		expectShown("beta");
	});

	it("the last app's pending refresh does not end the wait of the next build", async () => {
		files.alpha = ["index.html"];
		ide.enterIdeView("alpha", "alpha", "/apps/alpha/index.html");
		await settle();
		expectShown("alpha");
		ide.ideRefreshPreview();
		quickBuild("beta");
		await settle();
		expectWaiting();
	});
});

describe("coming back to an app that was a Quick build", () => {
	beforeEach(async () => {
		quickBuild("beta");
		files.beta = ["index.html"];
		await agentEvent("beta", { type: "done" });
	});

	it("from the Apps page, after leaving", async () => {
		ide.exitIdeView();
		expect(frame().src).toBe("about:blank");
		ide.enterIdeView("beta", "beta", "/apps/beta/index.html");
		await settle();
		expectShown("beta");
	});

	it("after the page reloads, from the session saved when the build began", async () => {
		expect(ide.ideRestoreSession()).toBe(true);
		await settle();
		expectShown("beta");
	});
});
