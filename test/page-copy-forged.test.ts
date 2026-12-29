// @vitest-environment happy-dom
//
// Edit by hand for a page that already exists (public/js/page-copy.js). The
// page being copied is not trusted: a script in it can post the message a copy
// arrives in. The shell takes one only as the answer to a press the user just
// made, from the preview's own frame and origin, once. The Browser pane's
// button exists only with the desktop app and only for a page this computer
// serves. The scripts are evaluated verbatim against app.html's markup.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (file: string) => readFileSync(join(publicDir, file), "utf8");
const COPY = "by-hand-0123456789ab";
const ORIGIN: Record<string, string> = { recipes: "http://127.0.0.1:51300", [COPY]: "http://127.0.0.1:51301" };
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const byId = (id: string) => document.getElementById(id)!;
const frame = () => byId("preview-tab-frame") as HTMLIFrameElement;
const HTML = "<!DOCTYPE html><html><body><h1>Recipes</h1></body></html>";

type Post = { url: string; body: Record<string, unknown> };
let page: Record<string, any>;
let orders: ReturnType<typeof vi.fn>;
let posts: Post[];
let answer: { status: number; body: Record<string, unknown> };
const listeners: Array<[string, EventListener]> = [];

function post(data: unknown, from: { origin?: string; source?: unknown } = {}) {
	window.dispatchEvent(new MessageEvent("message", { data, origin: from.origin ?? ORIGIN.recipes, source: (from.source ?? frame().contentWindow) as never }));
}
const asked = () => orders.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((o) => o.type === "lax-page-freeze");
// happy-dom does not run markup's onclick, so the button's own call is made here.
const press = () => (window as any).laxMockupEditor.startHere();
const finishLoad = async () => { page.onLoad?.(); await settle(); };

/** The shell with the chat's app (no mockup) in the Preview; `desktop` is the desktop app's bridge, when there is one. */
async function open(desktop?: Record<string, unknown>) {
	localStorage.clear(); sessionStorage.clear();
	const app = document.createElement("template");
	app.innerHTML = read("app.html");
	document.body.innerHTML = '<textarea id="msg-input"></textarea>';
	document.body.append(document.importNode(app.content.querySelector("#preview-tab-body")!, true), document.importNode(app.content.querySelector("#browser-tab-body")!, true));
	let src = "";
	Object.defineProperty(frame(), "src", { configurable: true, get: () => src, set: (v: string) => { src = v; } });
	orders = vi.fn();
	frame().contentWindow!.postMessage = orders as never;
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 700, bottom: 600, width: 700, height: 600 } as DOMRect);
	Object.assign(document, { elementsFromPoint: () => [frame(), document.body] });
	const add = window.addEventListener.bind(window);
	vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener) => { listeners.push([type, fn]); add(type, fn); }) as never);
	posts = []; answer = { status: 200, body: { ok: true, app: COPY } };
	if (desktop) Object.assign(window, { desktop: { browser: desktop } });
	page = {
		window, API: "", AUTH_TOKEN: "op", activeChat: { id: "ide-recipes" }, agentFeedsOpen: true, sidePanelTab: "overview",
		confirm: vi.fn(() => true),
		isLaxAppOrigin: (origin: string) => Object.values(ORIGIN).includes(origin),
		chatModeOf: () => "code",
		loadAppPreview: (f: HTMLIFrameElement, id: string, _still: unknown, onLoad: () => void) => { f.src = `${ORIGIN[id]}/apps/${id}/index.html`; page.onLoad = onLoad; },
		loadAppFileTree: () => {},
		toggleAgentFeeds: () => { page.agentFeedsOpen = !page.agentFeedsOpen; },
		switchSidePanelTab: (tab: string) => { page.sidePanelTab = tab; byId("preview-tab-body").style.display = tab === "preview" ? "" : "none"; (window as any).laxPreviewTab.rememberTab(tab); if (tab === "preview") (window as any).laxPreviewTab.onTabShown(); },
		fetch: async (url: string, opts?: { method?: string; body?: string }) => {
			if (opts?.method !== "POST") return { ok: true, status: 200, json: async () => ({ exists: true, mockup: url.includes(COPY), version: "v1", viewports: {} }) };
			posts.push({ url, body: JSON.parse(opts.body!) });
			return { ok: answer.status === 200, status: answer.status, json: async () => answer.body };
		},
	};
	Object.assign(window, { ChatStreamStore: { subscribeAll: () => {} } });
	const names = Object.keys(page).filter((k) => k !== "window");
	const scope = new Proxy(page, { has: (_t, k) => names.includes(String(k)) });
	new Function("scope", `with (scope) {\n${["preview-tab.js", "apps-ide-picker.js", "mockup-editor.js", "page-copy.js"].map((f) => read(`js/${f}`)).join("\n")}\n}`)(scope);
	(window as any).laxPreviewTab.rememberOpen(true);
	page.switchSidePanelTab("preview");
	await finishLoad();
	await settle();
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
	for (const name of ["laxMockupEditor", "laxPreviewTab", "laxPageCopy", "ChatStreamStore", "setPreviewView", "desktop"]) delete (window as any)[name];
});

describe("Edit by hand above the Preview", () => {
	it("is offered for an app that is no mockup, and asks the page for a copy", async () => {
		await open();
		expect(frame().src).toContain("/apps/recipes/");
		expect(byId("mockup-edit-btn").style.display).toBe("");
		press();
		expect(asked()).toHaveLength(1);
		expect(typeof asked()[0].nonce).toBe("string");
		expect(orders.mock.calls.every((c) => c[1] === ORIGIN.recipes)).toBe(true);
		expect(posts).toEqual([]);
	});

	it("takes the page's answer once, for the press that asked, and opens the copy in the editor", async () => {
		await open();
		press();
		const nonce = asked()[0].nonce;
		post({ type: "lax-page-copy", nonce, html: HTML, title: "Recipes" });
		await settle();
		expect(posts).toEqual([{ url: "/api/apps/hand-copy", body: { html: HTML, title: "Recipes", from: { app: "recipes" }, sessionId: "ide-recipes" } }]);
		expect(frame().src).toContain(`/apps/${COPY}/`);
		await finishLoad();
		expect((window as any).laxMockupEditor.editing()).toBe(true);
		expect(byId("mockup-bar").style.display).toBe("");
		// The same answer again is nobody's.
		post({ type: "lax-page-copy", nonce, html: HTML, title: "Recipes" });
		await settle();
		expect(posts).toHaveLength(1);
		// Discarding the copy shows the chat's own app again.
		(window as any).laxMockupEditor.discard();
		expect(frame().src).toContain("/apps/recipes/");
	});

	it("ignores a copy nobody asked for, or one from elsewhere", async () => {
		await open();
		post({ type: "lax-page-copy", nonce: "guess", html: HTML });
		press();
		const nonce = asked()[0].nonce;
		post({ type: "lax-page-copy", nonce: "guess", html: HTML });
		post({ type: "lax-page-copy", nonce, html: HTML }, { origin: "http://127.0.0.1:9999" });
		post({ type: "lax-page-copy", nonce, html: HTML }, { source: window });
		post({ type: "lax-mockup-doc", nonce, html: HTML, edits: [] });
		await settle();
		expect(posts).toEqual([]);
		expect(frame().src).toContain("/apps/recipes/");
	});

	it("says why when the page or the server gives no copy", async () => {
		await open();
		press();
		post({ type: "lax-page-copy", nonce: asked()[0].nonce, html: "" });
		await settle();
		expect(byId("preview-copy-status").textContent).toContain("could not be copied");
		answer = { status: 422, body: { error: "The copy still holds a script." } };
		press();
		post({ type: "lax-page-copy", nonce: asked()[1].nonce, html: HTML });
		await settle();
		expect(byId("preview-copy-status").textContent).toBe("Not copied. The copy still holds a script.");
		expect(frame().src).toContain("/apps/recipes/");
		expect((window as any).laxMockupEditor.editing()).toBe(false);
	});

	it("gives up on a page that never answers", async () => {
		await open();
		vi.useFakeTimers();
		press();
		const nonce = asked()[0].nonce;
		vi.advanceTimersByTime(20_001);
		expect(byId("preview-copy-status").textContent).toContain("did not answer");
		post({ type: "lax-page-copy", nonce, html: HTML });
		expect(posts).toEqual([]);
	});
});

describe("Edit by hand in the Browser pane", () => {
	const button = () => byId("browser-edit-by-hand-btn") as HTMLButtonElement;

	it("is not there without the desktop app", async () => {
		await open();
		expect(button().style.display).toBe("none");
	});

	it("is for a page this computer serves, and no other", async () => {
		await open({ freezePage: vi.fn(), getNavState: async () => ({ url: "https://example.com/" }) });
		expect(button().style.display).toBe("");
		expect(button().disabled).toBe(true);
		for (const url of ["http://example.com/", "http://127.0.0.1.example.com/", "https://localhost:5173/", "about:blank", ""]) {
			(window as any).laxPageCopy.browserAt(url);
			expect(button().disabled, url).toBe(true);
		}
		for (const url of ["http://localhost:5173/clients", "http://127.0.0.1:7007/apps/shop/", "http://localhost/"]) {
			(window as any).laxPageCopy.browserAt(url);
			expect(button().disabled, url).toBe(false);
		}
	});

	it("saves the desktop's copy under the page's address, and comes back to the Browser pane afterwards", async () => {
		const freezePage = vi.fn(async () => ({ html: HTML, url: "http://localhost:5173/clients", title: "Clients" }));
		await open({ freezePage, getNavState: async () => ({ url: "http://localhost:5173/clients" }) });
		page.switchSidePanelTab("browser");
		(window as any).laxPageCopy.fromBrowser();
		await settle();
		expect(freezePage).toHaveBeenCalledTimes(1);
		expect(posts).toEqual([{ url: "/api/apps/hand-copy", body: { html: HTML, title: "Clients", from: { url: "http://localhost:5173/clients" }, sessionId: "ide-recipes" } }]);
		expect(page.sidePanelTab).toBe("preview");
		expect(frame().src).toContain(`/apps/${COPY}/`);
		await finishLoad();
		(window as any).laxMockupEditor.discard();
		expect(page.sidePanelTab).toBe("browser");
	});

	it("says what the desktop said when there is no copy", async () => {
		await open({ freezePage: async () => ({ error: "The page changed while it was being copied. Try again." }), getNavState: async () => ({ url: "http://localhost:5173/" }) });
		(window as any).laxPageCopy.fromBrowser();
		await settle();
		expect(byId("browser-copy-status").textContent).toBe("Not copied. The page changed while it was being copied. Try again.");
		expect(posts).toEqual([]);
	});
});
