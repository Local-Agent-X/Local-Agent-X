// @vitest-environment happy-dom
//
// The page being edited is not trusted: a script in it can post any message the
// mockup editor listens for. The shell (public/js/mockup-editor.js) takes one
// only while the user is editing that app, from its frame and origin, with the
// preview on screen and uncovered; and a document only as the answer to a Save
// the user just pressed. The scripts are evaluated verbatim against app.html's
// markup; happy-dom lays nothing out, so rectangles and hit tests are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (file: string) => readFileSync(join(publicDir, file), "utf8");
const ORIGIN: Record<string, string> = { recipes: "http://127.0.0.1:51300", other: "http://127.0.0.1:51301" };
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const byId = (id: string) => document.getElementById(id)!;
const frame = () => byId("preview-tab-frame") as HTMLIFrameElement;

type Editor = Record<string, (...args: unknown[]) => unknown>;
type Post = { url: string; body: Record<string, unknown> };
let page: Record<string, any>;
let editor: Editor;
let orders: ReturnType<typeof vi.fn>;
let posts: Post[];
let sent: string[];
let covered: boolean;
let answer: { status: number; body: Record<string, unknown> };
let emit: (chat: string, ev: Record<string, unknown>) => void;
const listeners: Array<[string, EventListener]> = [];
const DOC = { type: "lax-mockup-doc", html: "<!DOCTYPE html><html></html>", edits: [{ kind: "delete" }] };
const STATE = { type: "lax-mockup-state", count: 2, canUndo: true, canRedo: false, selected: { selector: "#buy", text: "Buy", dims: "10x20px", note: 0 } };

function post(data: unknown, from: { origin?: string; source?: unknown } = {}) {
	window.dispatchEvent(new MessageEvent("message", { data, origin: from.origin ?? ORIGIN.recipes, source: (from.source ?? frame().contentWindow) as never }));
}
const lastOrder = (type: string) => orders.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((o) => o.type === type).pop();
const pressed = () => lastOrder("lax-mockup-order")!.nonce as string;
const loadCount = () => (page.loads as number);
const finishLoad = async () => { page.onLoad?.(); await settle(); };

async function edit(app = "recipes", chat = "chat-1") {
	editor.requested(chat, { app, toolCallId: `call-${Math.random()}` });
	await finishLoad();
	expect(editor.editing()).toBe(true);
}

beforeEach(async () => {
	localStorage.clear(); sessionStorage.clear();
	const app = document.createElement("template");
	app.innerHTML = read("app.html");
	document.body.innerHTML = '<textarea id="msg-input"></textarea>';
	document.body.append(document.importNode(app.content.querySelector("#preview-tab-body")!, true));
	byId("preview-tab-body").style.display = "none";
	let src = "";
	Object.defineProperty(frame(), "src", { configurable: true, get: () => src, set: (v: string) => { src = v; } });
	orders = vi.fn();
	frame().contentWindow!.postMessage = orders as never;
	covered = false;
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 700, bottom: 600, width: 700, height: 600 } as DOMRect);
	Object.assign(document, { elementsFromPoint: () => (covered ? [document.body] : [frame(), document.body]) });
	const add = window.addEventListener.bind(window);
	vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener) => { listeners.push([type, fn]); add(type, fn); }) as never);
	posts = []; sent = []; answer = { status: 200, body: { ok: true, message: "the message" } };
	Object.assign(window, { tellAgent: (text: string) => { sent.push(text); } });
	page = {
		window, API: "", AUTH_TOKEN: "op", activeChat: { id: "chat-1" }, agentFeedsOpen: true, sidePanelTab: "overview", loads: 0,
		confirm: vi.fn(() => true),
		isLaxAppOrigin: (origin: string) => Object.values(ORIGIN).includes(origin),
		chatModeOf: (c: { id: string }) => (c.id.startsWith("ide-") ? "code" : "chat"),
		loadAppPreview: (f: HTMLIFrameElement, id: string, _still: unknown, onLoad: () => void) => { page.loads++; f.src = `${ORIGIN[id]}/apps/${id}/index.html`; page.onLoad = onLoad; },
		loadAppFileTree: () => {},
		toggleAgentFeeds: () => { page.agentFeedsOpen = !page.agentFeedsOpen; },
		switchSidePanelTab: (tab: string) => { page.sidePanelTab = tab; byId("preview-tab-body").style.display = tab === "preview" ? "" : "none"; (window as any).laxPreviewTab.rememberTab(tab); if (tab === "preview") (window as any).laxPreviewTab.onTabShown(); },
		fetch: async (url: string, opts?: { method?: string; body?: string }) => {
			if (opts?.method !== "POST") return { ok: true, status: 200, json: async () => ({ exists: true, mockup: true, version: "v1", viewports: { phone: { width: 390, height: 844 }, tablet: { width: 820, height: 1180 } } }) };
			posts.push({ url, body: JSON.parse(opts.body!) });
			return { ok: answer.status === 200, status: answer.status, json: async () => answer.body };
		},
	};
	Object.assign(window, { ChatStreamStore: { subscribeAll: (fn: (s: string, e: null, ev: unknown) => void) => { emit = (chat, ev) => fn(chat, null, ev); } } });
	const names = Object.keys(page).filter((k) => k !== "window");
	const scope = new Proxy(page, { has: (_t, k) => names.includes(String(k)) });
	new Function("scope", `with (scope) {\n${["preview-tab.js", "apps-ide-picker.js", "mockup-editor.js"].map((f) => read(`js/${f}`)).join("\n")}\n}`)(scope);
	editor = (window as any).laxMockupEditor;
	(window as any).laxPreviewTab.rememberOpen(true);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
	for (const name of ["laxMockupEditor", "laxPreviewTab", "tellAgent", "ChatStreamStore", "setPreviewView"]) delete (window as any)[name];
});

describe("opening", () => {
	it("shows the mockup in an ordinary chat, in edit mode, at the agent's request", async () => {
		await edit();
		expect(page.sidePanelTab).toBe("preview");
		expect(frame().src).toContain("/apps/recipes/");
		expect(lastOrder("lax-mockup-edit")).toEqual({ type: "lax-mockup-edit", on: true });
		expect(orders.mock.calls.every((c) => c[1] === ORIGIN.recipes)).toBe(true);
		expect(byId("mockup-bar").style.display).toBe("");
	});

	it("waits for its chat, and acts on one request once", async () => {
		editor.requested("chat-2", { app: "recipes", toolCallId: "c1" });
		expect(loadCount()).toBe(0);
		page.activeChat = { id: "chat-2" };
		(window as any).laxPreviewTab.onChatChanged();
		await finishLoad();
		expect(editor.editing()).toBe(true);
		const loads = loadCount();
		editor.requested("chat-2", { app: "recipes", toolCallId: "c1" }); // replayed after a reconnect
		expect(loadCount()).toBe(loads);
	});

	it("ignores a request whose app is not an app name", () => {
		editor.requested("chat-1", { app: "../../etc", toolCallId: "c1" });
		editor.requested("chat-1", { app: 'x" onload="', toolCallId: "c2" });
		expect(loadCount()).toBe(0);
	});
});

describe("a forged document", () => {
	it("with editing off does nothing", async () => {
		(window as any).laxPreviewTab.onTabShown();
		post({ ...DOC, nonce: "" }); post({ ...DOC }); post(STATE);
		await settle();
		expect(posts).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("without a pressed Save, or with another number than that press's, does nothing", async () => {
		await edit();
		for (const nonce of ["", undefined, null, "guess"]) post({ ...DOC, nonce });
		await settle();
		expect(posts).toEqual([]);
		editor.save();
		post({ ...DOC, nonce: "guess" });
		await settle();
		expect(posts).toEqual([]);
	});

	it("from another window, another origin, another chat or a covered preview does nothing", async () => {
		await edit();
		editor.save();
		const nonce = pressed();
		post({ ...DOC, nonce }, { source: window });
		post({ ...DOC, nonce }, { origin: ORIGIN.other });
		covered = true;
		post({ ...DOC, nonce });
		covered = false;
		page.activeChat = { id: "chat-2" };
		post({ ...DOC, nonce });
		page.activeChat = { id: "chat-1" };
		await settle();
		expect(posts).toEqual([]);
		// The genuine one still goes through, once.
		post({ ...DOC, nonce }); post({ ...DOC, nonce });
		await settle();
		expect(posts).toHaveLength(1);
	});

	it("after the wait has run out does nothing", async () => {
		await edit();
		vi.useFakeTimers();
		editor.save();
		const nonce = pressed();
		vi.advanceTimersByTime(10_001);
		post({ ...DOC, nonce });
		await settle();
		expect(posts).toEqual([]);
		expect(byId("mockup-status").textContent).toContain("did not answer");
	});

	it("that is not a document is not saved", async () => {
		await edit();
		editor.save();
		post({ type: "lax-mockup-doc", nonce: pressed(), html: { evil: 1 }, edits: "x" });
		await settle();
		expect(posts).toEqual([]);
	});
});

describe("a forged state", () => {
	it("with editing off, from elsewhere, or covered changes nothing", async () => {
		post(STATE);
		await edit();
		post(STATE, { origin: ORIGIN.other }); post(STATE, { source: window });
		covered = true;
		post(STATE);
		expect(byId("mockup-count").textContent).toBe("0 edits");
	});

	it("is shown as one bounded plain line, whatever it holds", async () => {
		await edit();
		post({ ...STATE, count: 1e9, selected: { selector: "a\n\u202Eb`c", text: "<img src=x onerror=1>\u0000" + "y".repeat(9000), dims: { toString: 1 }, note: "__proto__" } });
		const shown = byId("mockup-selected");
		expect(shown.children).toHaveLength(0);
		expect(shown.textContent).toMatch(/^<img src=x onerror=1> y{1,80} · a b c$/);
		expect(byId("mockup-count").textContent).toBe("9999 edits");
		post({ ...STATE, count: "7", canUndo: "yes", selected: "x" });
		expect(byId("mockup-count").textContent).toBe("0 edits");
		expect((byId("mockup-undo") as HTMLButtonElement).disabled).toBe(true);
	});
});

describe("Save and send", () => {
	it("saves for the chat that asked, sends its message once, and ends editing", async () => {
		await edit();
		post(STATE);
		(byId("mockup-note") as HTMLInputElement).value = "bigger please";
		editor.pinNote();
		const noted = lastOrder("lax-mockup-order")!;
		expect(noted).toEqual({ type: "lax-mockup-order", order: "note", note: 1 }); // never the words
		editor.setView("phone");
		editor.save();
		post({ ...DOC, nonce: pressed() });
		await settle();
		expect(posts).toHaveLength(1);
		expect(posts[0].url).toBe("/api/apps/recipes/mockup");
		expect(posts[0].body).toMatchObject({ html: DOC.html, edits: DOC.edits, notes: { 1: "bigger please" }, view: { name: "phone", width: 390, height: 844 }, version: "v1", sessionId: "chat-1", overwrite: false });
		expect(sent).toEqual(["the message"]);
		expect(editor.editing()).toBe(false);
	});

	it("a refused save keeps the edits and says why", async () => {
		await edit();
		post(STATE);
		answer = { status: 409, body: { error: "This chat is in plan mode." } };
		editor.save();
		post({ ...DOC, nonce: pressed() });
		await settle();
		expect(sent).toEqual([]);
		expect(editor.editing()).toBe(true);
		expect(byId("mockup-status").textContent).toContain("plan mode");
	});

	it("over a page the agent changed meanwhile, asks before writing", async () => {
		await edit();
		answer = { status: 409, body: { changed: true, error: "changed" } };
		page.confirm.mockReturnValueOnce(true).mockReturnValue(false);
		editor.save();
		post({ ...DOC, nonce: pressed() });
		await settle();
		expect(posts.map((p) => p.body.overwrite)).toEqual([false, true]);
	});

	it("a save that ends after the user left waits for that chat", async () => {
		await edit();
		post(STATE);
		editor.save();
		post({ ...DOC, nonce: pressed() });
		page.activeChat = { id: "chat-2" };
		await settle();
		expect(sent).toEqual([]);
		page.activeChat = { id: "chat-1" };
		(window as any).laxPreviewTab.onChatChanged();
		expect(sent).toEqual(["the message"]);
	});
});

describe("unsaved edits", () => {
	const agentWrote = () => { emit("chat-1", { type: "tool_end", toolName: "write" }); vi.advanceTimersByTime(600); };

	it("hold back the automatic reload, which works again once they are discarded", async () => {
		await edit();
		vi.useFakeTimers();
		const before = loadCount();
		agentWrote();
		expect(loadCount()).toBe(before + 1); // nothing edited yet
		await finishLoad();
		post({ ...STATE, count: 0, typing: true }); // the first words are still being typed
		agentWrote();
		expect(loadCount()).toBe(before + 1);
		post(STATE);
		agentWrote();
		expect(loadCount()).toBe(before + 1);

		page.confirm.mockReturnValueOnce(false);
		editor.discard();
		expect(page.confirm).toHaveBeenLastCalledWith("Discard 2 unsaved edits to this mockup?");
		expect(editor.editing()).toBe(true);
		editor.discard();
		expect(editor.editing()).toBe(false);
		expect(loadCount()).toBe(before + 2);
		await finishLoad();
		agentWrote();
		expect(loadCount()).toBe(before + 3);
		expect(posts).toEqual([]);
	});

	it("keep the page loaded while another chat is open, and the other chat can let them go", async () => {
		await edit();
		post(STATE);
		const src = frame().src;
		page.activeChat = { id: "ide-other" };
		(window as any).laxPreviewTab.rememberOpen(true);
		(window as any).laxPreviewTab.onChatChanged();
		expect(frame().src).toBe(src);
		expect(byId("mockup-bar").style.display).toBe("none");
		expect(byId("preview-tab-empty").textContent).toContain('"recipes" has unsaved edits');
		(byId("preview-tab-empty").querySelector("button") as HTMLButtonElement).click();
		expect(editor.editing()).toBe(false);
		expect(frame().src).toContain("/apps/other/");
	});

	it("the reload button asks first", async () => {
		await edit();
		post(STATE);
		const before = loadCount();
		page.confirm.mockReturnValueOnce(false);
		(window as any).refreshPreviewTab();
		expect(loadCount()).toBe(before);
		(window as any).refreshPreviewTab();
		expect(loadCount()).toBe(before + 1);
	});
});

describe("the page's width", () => {
	it("a phone is 390x844 shrunk to fit, and a width out of range is refused", async () => {
		const stage = byId("preview-tab-stage");
		Object.defineProperty(stage, "clientWidth", { value: 700 });
		Object.defineProperty(stage, "clientHeight", { value: 422 });
		await edit();
		expect(frame().style.width).toBe("1280px");
		editor.setView("phone");
		expect([frame().style.width, frame().style.height, frame().style.transform]).toEqual(["390px", "844px", "scale(0.5)"]);
		expect(frame().style.left).toBe("253px");
		editor.setView("custom", "600");
		expect([frame().style.width, frame().style.height]).toEqual(["600px", "422px"]);
		editor.setView("custom", "20");
		expect(frame().style.width).toBe("600px");
		editor.discard();
		expect(frame().style.width).toBe("");
	});
});
