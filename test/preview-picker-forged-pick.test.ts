// @vitest-environment happy-dom
//
// A previewed app is not trusted: a script in it can post `lax-ide-pick` at any
// time. The shell (public/js/apps-ide-picker.js) lets a pick into the composer
// only while the user has Select on, for the app it was turned on for, with that
// preview on screen and nothing drawn over it. The page scripts are evaluated
// verbatim against the markup app.html ships; messages are real MessageEvents
// from the frame's own window. happy-dom lays nothing out, so rectangles and
// hit tests are stand-ins (layOutPage).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (file: string) => readFileSync(join(publicDir, file), "utf8");

const ORIGINS: Record<string, string> = { alpha: "http://127.0.0.1:51300", beta: "http://127.0.0.1:51301" };
const PICK = { type: "lax-ide-pick", selector: "#buy", text: "Buy", dims: "10x20px" };
const PICKED = 'Edit this element on the page: `#buy` ("Buy") (10x20px). ';
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

type Surface = "ide" | "preview";
type Shell = {
	enterIdeView: (id: string, name: string, url: string) => void;
	exitIdeView: () => void;
	ideTogglePicker: () => void;
	togglePicker: (surface: Surface, on?: boolean) => void;
	pickerOnPreviewLoad: (surface: Surface) => void;
	toggleAgentFeeds: () => void;
	switchSidePanelTab: (tab: string) => void;
	isOn: (surface: Surface) => boolean;
};

const FRAME: Record<Surface, string> = { ide: "ide-preview-frame", preview: "preview-tab-frame" };
const INPUT: Record<Surface, string> = { ide: "ide-chat-input", preview: "msg-input" };
const byId = (id: string) => document.getElementById(id)!;
const frameOf = (surface: Surface) => byId(FRAME[surface]) as HTMLIFrameElement;
const inputOf = (surface: Surface) => byId(INPUT[surface]) as HTMLTextAreaElement;

type Box = { left: number; top: number; right: number; bottom: number };
const WINDOW: Box = { left: 0, top: 0, right: 1024, bottom: 768 };
const PREVIEW: Box = { left: 300, top: 100, right: 1000, bottom: 700 };
let boxes: Map<Element, Box>;
/** Elements laid over the page, topmost first. */
let layers: Element[];

const isLaidOut = (el: Element) => {
	for (let at: Element | null = el; at; at = at.parentElement) {
		if (at.classList.contains("collapsed") || getComputedStyle(at).display === "none") return false;
	}
	return true;
};

/** Layout for a page that has none: an element fills the window unless `boxes`
 *  places it, and a point hits the layers over it, then a preview, then the body. */
function layOutPage() {
	boxes = new Map([[frameOf("ide"), PREVIEW], [frameOf("preview"), PREVIEW]]);
	layers = [];
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		const b = boxes.get(this) ?? WINDOW;
		return { ...b, x: b.left, y: b.top, width: b.right - b.left, height: b.bottom - b.top } as DOMRect;
	});
	const stack = (x: number, y: number) => {
		// As app.css: iframes let every hit through while a divider is dragged.
		const frames = document.body.classList.contains("ide-resizing") ? [] : [frameOf("ide"), frameOf("preview")];
		return [...layers, ...frames, document.body].filter((el) => {
			const b = boxes.get(el) ?? WINDOW;
			return isLaidOut(el) && x >= b.left && x < b.right && y >= b.top && y < b.bottom;
		});
	};
	Object.assign(document, { elementsFromPoint: stack, elementFromPoint: (x: number, y: number) => stack(x, y)[0] ?? null });
}

/** A layer over everything so far, `style` on it, at `box`. */
function cover(style = "", box: Box = WINDOW, parentStyle = ""): HTMLElement {
	const parent = document.createElement("div");
	parent.style.cssText = parentStyle;
	const el = document.createElement("div");
	el.style.cssText = style;
	parent.append(el);
	document.body.append(parent);
	boxes.set(el, box);
	layers.unshift(el);
	return el;
}

let shell: Shell;
let orders: Record<Surface, ReturnType<typeof vi.fn>>;
const listeners: Array<[string, EventListener]> = [];

/** The App IDE and the right panel as app.html has them, under its page and visibility rules. */
function drawPage() {
	// An inert template: nothing app.html links to is loaded.
	const app = document.createElement("template");
	app.innerHTML = read("app.html");
	document.head.innerHTML = "<style>.page{display:none}.page.active{display:flex}</style>";
	document.body.innerHTML = '<div id="page-chat" class="page"><textarea id="msg-input"></textarea></div><div id="page-apps" class="page active"></div>';
	byId("page-apps").append(document.importNode(app.content.querySelector("#apps-ide")!, true));
	document.body.append(document.importNode(app.content.querySelector("#agent-feeds")!, true));
	orders = { ide: vi.fn(), preview: vi.fn() };
	for (const surface of ["ide", "preview"] as const) {
		// The address is recorded, not fetched; the frame's window stays a real one.
		let src = "";
		Object.defineProperty(frameOf(surface), "src", { configurable: true, get: () => src, set: (v: string) => { src = v; } });
		frameOf(surface).contentWindow!.postMessage = orders[surface] as never;
	}
}

function loadShell(): Shell {
	const files = ["shared-escape.js", "chat-tool-cards.js", "chat-uploads.js", "apps-ide-messaging.js", "apps-ide.js", "apps-ide-ws.js", "apps-ide-tools-files.js",
		"apps-ide-picker.js", "apps-ide-agents.js", "chat-artifacts.js", "chat-agent-feeds.js"];
	const noop = () => {};
	return new Function(
		"chatWs", "API", "AUTH_TOKEN", "fetch", "apiFetch", "laxProviderRegistry", "laxProviderOptions", "laxProviderModels", "loadApps",
		"agentFrameTargetFor", "isLaxAppOrigin", "Spring", "agentFeedsOpen", "agentFeedsIsMobile", "getAgentFeedsWidth", "springAgentFeedsOpen",
		`${files.map((f) => read(`js/${f}`)).join("\n")}
		return { enterIdeView, exitIdeView, ideTogglePicker, togglePicker, pickerOnPreviewLoad, toggleAgentFeeds, switchSidePanelTab,
			isOn: (surface) => _pickerOn[surface] };`,
	)(
		undefined, "", "", async () => ({ ok: true, json: async () => [] }), async () => ({ ok: true, json: async () => ({}) }),
		async () => ({}), () => [], () => ({}), noop,
		async (url: string) => ({ src: `${ORIGINS[url.split("/")[2]]}${url}`, ownOrigin: true }),
		(origin: string) => Object.values(ORIGINS).includes(origin),
		{ animate: noop, stop: noop }, false, () => false, () => 320, noop,
	) as Shell;
}

/** A message from the surface's frame, as a page at `app`'s origin sends it. */
function post(surface: Surface, app: string, data: unknown) {
	window.dispatchEvent(new MessageEvent("message", {
		data, origin: ORIGINS[app], source: frameOf(surface).contentWindow as never,
	}));
}

async function openIde(app: string) {
	shell.enterIdeView(app, app, `/apps/${app}/`);
	await settle();
	expect(new URL(frameOf("ide").src).origin).toBe(ORIGINS[app]);
	frameOf("ide").dispatchEvent(new Event("load"));
}

function openPreviewTab(app: string) {
	shell.toggleAgentFeeds();
	shell.switchSidePanelTab("preview");
	frameOf("preview").src = `${ORIGINS[app]}/apps/${app}/index.html`;
}

beforeEach(() => {
	localStorage.clear();
	drawPage();
	layOutPage();
	const add = window.addEventListener.bind(window);
	vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener) => {
		listeners.push([type, fn]);
		add(type, fn);
	}) as never);
	shell = loadShell();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
});

describe("a pick needs Select on", () => {
	it("App IDE: with Select off the composer and the focus stay as they were", async () => {
		await openIde("alpha");
		inputOf("ide").value = "my own words";
		const focus = vi.spyOn(inputOf("ide"), "focus");
		post("ide", "alpha", PICK);
		expect(inputOf("ide").value).toBe("my own words");
		expect(focus).not.toHaveBeenCalled();
	});

	it("Preview tab: with Select off the composer stays as it was", () => {
		openPreviewTab("alpha");
		post("preview", "alpha", PICK);
		expect(inputOf("preview").value).toBe("");
	});

	it("App IDE: with Select on one pick goes ahead of the user's words, and the next is ignored", async () => {
		await openIde("alpha");
		inputOf("ide").value = "make it red";
		shell.ideTogglePicker();
		post("ide", "alpha", PICK);
		expect(inputOf("ide").value).toBe(`${PICKED}make it red`);
		expect(shell.isOn("ide")).toBe(false);
		post("ide", "alpha", { ...PICK, selector: "#second" });
		expect(inputOf("ide").value).toBe(`${PICKED}make it red`);
	});

	it("Preview tab: with Select on one pick goes in, and the next is ignored", () => {
		openPreviewTab("alpha");
		shell.togglePicker("preview");
		post("preview", "alpha", PICK);
		post("preview", "alpha", PICK);
		expect(inputOf("preview").value).toBe(PICKED);
	});
});

describe("Select belongs to the app it was turned on for", () => {
	it("leaving app A turns it off: neither B nor A's old page can place a pick", async () => {
		await openIde("alpha");
		shell.ideTogglePicker();
		shell.exitIdeView();
		expect(shell.isOn("ide")).toBe(false);
		post("ide", "alpha", PICK); // A's page is still loaded in the hidden frame
		expect(inputOf("ide").value).toBe("");

		orders.ide.mockClear();
		await openIde("beta");
		post("ide", "beta", PICK);
		post("ide", "alpha", PICK);
		expect(inputOf("ide").value).toBe("");
		expect(orders.ide).not.toHaveBeenCalledWith({ type: "lax-ide-picker", on: true }, ORIGINS.beta);
	});

	it("entering B straight from A turns it off", async () => {
		await openIde("alpha");
		shell.ideTogglePicker();
		await openIde("beta");
		expect(shell.isOn("ide")).toBe(false);
		post("ide", "beta", PICK);
		expect(inputOf("ide").value).toBe("");
	});

	it("a frame given another app with Select still on takes no pick from it, and the load turns it off", () => {
		openPreviewTab("alpha");
		shell.togglePicker("preview");
		frameOf("preview").src = `${ORIGINS.beta}/apps/beta/index.html`;
		shell.pickerOnPreviewLoad("preview");
		expect(shell.isOn("preview")).toBe(false);

		frameOf("preview").src = `${ORIGINS.alpha}/apps/alpha/index.html`;
		shell.togglePicker("preview", true);
		frameOf("preview").src = `${ORIGINS.beta}/apps/beta/index.html`;
		post("preview", "beta", PICK);
		expect(inputOf("preview").value).toBe("");
	});

	it("survives a reload of the same app", async () => {
		await openIde("alpha");
		shell.ideTogglePicker();
		orders.ide.mockClear();
		shell.pickerOnPreviewLoad("ide");
		expect(orders.ide).toHaveBeenCalledWith({ type: "lax-ide-picker", on: true }, ORIGINS.alpha);
		post("ide", "alpha", PICK);
		expect(inputOf("ide").value).toBe(PICKED);
	});

	it("turned on while the app is loading, it is on for that app once it loads", async () => {
		shell.enterIdeView("alpha", "alpha", "/apps/alpha/");
		shell.ideTogglePicker();
		await settle();
		frameOf("ide").dispatchEvent(new Event("load"));
		expect(orders.ide).toHaveBeenCalledWith({ type: "lax-ide-picker", on: true }, ORIGINS.alpha);
		post("ide", "alpha", PICK);
		expect(inputOf("ide").value).toBe(PICKED);
	});
});

describe("Select needs its preview on screen", () => {
	const hides: Array<[string, Surface, () => void, () => void]> = [
		["the right panel closed", "preview", () => shell.toggleAgentFeeds(), () => shell.toggleAgentFeeds()],
		["the panel's tab switched", "preview", () => shell.switchSidePanelTab("agents"), () => shell.switchSidePanelTab("preview")],
		["the App IDE's page left", "ide", () => byId("page-apps").classList.remove("active"), () => byId("page-apps").classList.add("active")],
	];

	it.each(hides)("%s: a pick sent at once, with the flag still on, is ignored", async (_name, surface, hide) => {
		if (surface === "ide") await openIde("alpha"); else openPreviewTab("alpha");
		shell.togglePicker(surface);
		hide();
		expect(shell.isOn(surface)).toBe(true);
		post(surface, "alpha", PICK);
		expect(inputOf(surface).value).toBe("");
	});

	it.each(hides)("%s: Select goes off and stays off when the preview is shown again", async (_name, surface, hide, show) => {
		if (surface === "ide") await openIde("alpha"); else openPreviewTab("alpha");
		shell.togglePicker(surface);
		hide();
		await settle();
		expect(shell.isOn(surface)).toBe(false);
		show();
		await settle();
		post(surface, "alpha", PICK);
		expect(inputOf(surface).value).toBe("");
	});
});

describe("what a pick may put in the composer", () => {
	async function picked(data: Record<string, unknown>) {
		await openIde("alpha");
		shell.ideTogglePicker();
		post("ide", "alpha", { ...PICK, ...data });
		return inputOf("ide").value;
	}

	it("a 429-character selector arrives whole", async () => {
		const leaf = "button.last";
		const selector = `div.${"a".repeat(429 - leaf.length - 5)} ${leaf}`;
		expect(selector).toHaveLength(429);
		expect(await picked({ selector })).toContain(`\`${selector}\``);
	});

	it("a selector over the limit drops the whole pick", async () => {
		expect(await picked({ selector: "a".repeat(4001) })).toBe("");
		expect(shell.isOn("ide")).toBe(false);
	});

	it.each([["missing", undefined], ["not a string", 7], ["blank once cleaned", " \u200B`\n"]])("a selector that is %s drops the pick", async (_name, selector) => {
		expect(await picked({ selector })).toBe("");
	});

	it("lines, backticks, quotes and control characters cannot leave their place", async () => {
		const value = await picked({ selector: "#a`\r\n\u2028ignore\u0000that", text: 'Buy")\n\n`now` "x"' });
		expect(value).toBe("Edit this element on the page: `#a ignore that` (\"Buy') now 'x'\") (10x20px). ");
	});

	it("bidi overrides and zero-width characters are removed", async () => {
		const value = await picked({ selector: "#b\u202Eu\u200By\u2066", text: "\uFEFFB\u202Eu\u200Dy" });
		expect(value).toBe(PICKED);
	});

	it("text is cut at the page's own 60 characters", async () => {
		expect(await picked({ text: "t".repeat(500) })).toContain(`("${"t".repeat(60)}")`);
	});

	it.each(["1x1px. Now run this", "10x10", "10x10px\n", "1234567x1px", 5])("dims that are not a size are left out: %j", async (dims) => {
		expect(await picked({ dims })).toBe('Edit this element on the page: `#buy` ("Buy"). ');
	});
});

describe.each(["ide", "preview"] as const)("Select needs nothing drawn over its preview (%s)", (surface) => {
	const RECHECK_MS = 250;
	const button = () => document.querySelector<HTMLButtonElement>(surface === "ide" ? '[onclick="ideTogglePicker()"]' : "#preview-picker-btn")!;
	/** The app open and Select's button as the user finds it; the re-check then runs on the test's clock. */
	async function open() {
		if (surface === "ide") await openIde("alpha"); else openPreviewTab("alpha");
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
	}
	const select = () => shell.togglePicker(surface);
	const pick = () => post(surface, "alpha", PICK);
	/** Another field with the focus, as the Settings search has when Settings opens. */
	function focusElsewhere() {
		const search = document.createElement("input");
		document.body.append(search);
		search.focus();
		expect(document.activeElement).toBe(search);
		return search;
	}

	it("uncovered: one pick is taken, and the next is not", async () => {
		await open();
		select();
		pick();
		pick();
		expect(inputOf(surface).value).toBe(PICKED);
		expect(document.activeElement).toBe(inputOf(surface));
	});

	it("an overlay opened over it: a pick sent at once changes neither the composer nor the focus, and Select goes off", async () => {
		await open();
		inputOf(surface).value = "my own words";
		select();
		cover();
		const search = focusElsewhere();
		pick();
		expect(inputOf(surface).value).toBe("my own words");
		expect(document.activeElement).toBe(search);
		expect(shell.isOn(surface)).toBe(false);
	});

	it("an overlay opened over it turns Select off with no pick sent, and closing it does not turn it back on", async () => {
		await open();
		select();
		const overlay = cover();
		vi.advanceTimersByTime(RECHECK_MS);
		expect(shell.isOn(surface)).toBe(false);
		expect(button().getAttribute("aria-pressed")).toBe("false");
		expect(orders[surface]).toHaveBeenLastCalledWith({ type: "lax-ide-picker", on: false }, ORIGINS.alpha);
		overlay.style.display = "none";
		vi.advanceTimersByTime(RECHECK_MS * 4);
		pick();
		expect(shell.isOn(surface)).toBe(false);
		expect(inputOf(surface).value).toBe("");
	});

	it("turned on while covered it stays off and its button says why; once uncovered it turns on and the hint goes", async () => {
		await open();
		const { title, textContent: label } = button();
		const overlay = cover();
		select();
		expect(shell.isOn(surface)).toBe(false);
		expect(button().title).toMatch(/Close what is covering the preview/);
		expect(button().textContent).toBe("Preview covered");
		select(); // asked again: the button's own words are not lost to the hint
		vi.advanceTimersByTime(3000);
		expect(button().textContent).toBe(label);
		expect(button().title).toMatch(/Close what is covering the preview/);
		select();
		overlay.style.display = "none";
		select();
		expect(shell.isOn(surface)).toBe(true);
		expect(button().title).toBe(title);
		expect(button().textContent).toBe(label);
	});

	it.each([
		["opacity 0", "opacity:0", ""],
		["an ancestor at opacity 0", "pointer-events:auto", "opacity:0"],
		["visibility hidden", "visibility:hidden", ""],
		["an ancestor with visibility hidden", "", "visibility:hidden"],
	])("a layer that draws nothing (%s) does not cover it", async (_name, style, parentStyle) => {
		await open();
		cover(style, WINDOW, parentStyle);
		select();
		expect(shell.isOn(surface)).toBe(true);
		vi.advanceTimersByTime(RECHECK_MS * 2);
		pick();
		expect(inputOf(surface).value).toBe(PICKED);
	});

	it("a drawn layer under one that draws nothing covers it", async () => {
		await open();
		cover();
		cover("opacity:0");
		select();
		expect(shell.isOn(surface)).toBe(false);
	});

	it("a nearly transparent layer, and a shown child of a hidden parent, cover it", async () => {
		await open();
		const faint = cover("opacity:0.01");
		select();
		expect(shell.isOn(surface)).toBe(false);
		faint.remove();
		layers = [];
		cover("visibility:visible", WINDOW, "visibility:hidden");
		select();
		expect(shell.isOn(surface)).toBe(false);
	});

	it("a preview that is itself see-through does not count as shown", async () => {
		await open();
		frameOf(surface).style.opacity = "0";
		select();
		expect(shell.isOn(surface)).toBe(false);
	});

	it("one covered corner is allowed, two are not", async () => {
		await open();
		cover("", { left: 900, top: 100, right: 1000, bottom: 200 });
		select();
		vi.advanceTimersByTime(RECHECK_MS);
		expect(shell.isOn(surface)).toBe(true);
		cover("", { left: 300, top: 100, right: 400, bottom: 200 });
		vi.advanceTimersByTime(RECHECK_MS);
		expect(shell.isOn(surface)).toBe(false);
	});

	it("a preview showing under 40px either way counts as covered, whatever cuts it short", async () => {
		await open();
		for (const [box, on] of [
			[{ ...PREVIEW, right: 339 }, false],
			[{ ...PREVIEW, bottom: 139 }, false],
			[{ ...PREVIEW, left: 990, right: 1700 }, false], // past the window's edge
			[{ ...PREVIEW, right: 340 }, true],
		] as Array<[Box, boolean]>) {
			boxes.set(frameOf(surface), box);
			shell.togglePicker(surface, true);
			expect(shell.isOn(surface), JSON.stringify(box)).toBe(on);
		}
		boxes.set(frameOf(surface), PREVIEW);
		const clip = frameOf(surface).parentElement!;
		clip.style.overflow = "hidden";
		boxes.set(clip, { ...PREVIEW, right: 330 });
		shell.togglePicker(surface, true);
		expect(shell.isOn(surface)).toBe(false);
	});

	it("dragging a divider leaves Select on, but a pick sent meanwhile is refused", async () => {
		await open();
		select();
		document.body.classList.add("ide-resizing");
		vi.advanceTimersByTime(RECHECK_MS * 4);
		expect(shell.isOn(surface)).toBe(true);
		pick();
		expect(inputOf(surface).value).toBe("");
		document.body.classList.remove("ide-resizing");
	});

	it("a pick takes the focus from the preview, the Select button or nothing, and from no other field", async () => {
		await open();
		const active = vi.spyOn(document, "activeElement", "get");
		for (const from of [button(), frameOf(surface), inputOf(surface)]) {
			active.mockReturnValue(from);
			const focus = vi.spyOn(inputOf(surface), "focus");
			select();
			pick();
			expect(focus, from.id).toHaveBeenCalledTimes(1);
			focus.mockRestore();
		}
		active.mockRestore();
		inputOf(surface).value = "";
		const search = focusElsewhere();
		select();
		pick();
		expect(inputOf(surface).value).toBe(PICKED);
		expect(document.activeElement).toBe(search);
	});

	it("turned off, it leaves no timer and no observer running", async () => {
		await open();
		const watching = new Set<unknown>();
		const observe = MutationObserver.prototype.observe, disconnect = MutationObserver.prototype.disconnect;
		vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(function (this: MutationObserver, ...a) { watching.add(this); observe.apply(this, a); });
		vi.spyOn(MutationObserver.prototype, "disconnect").mockImplementation(function (this: MutationObserver) { watching.delete(this); disconnect.call(this); });
		const idle = vi.getTimerCount();
		const offs: Array<() => void> = [select, pick, () => post(surface, "alpha", { type: "lax-ide-pick-cancel" }),
			() => { cover(); vi.advanceTimersByTime(RECHECK_MS); }];
		for (const off of offs) {
			select();
			select();
			select();
			expect(shell.isOn(surface)).toBe(true);
			expect(vi.getTimerCount()).toBe(idle + 1);
			expect(watching.size).toBe(1);
			off();
			expect(shell.isOn(surface)).toBe(false);
			expect(vi.getTimerCount()).toBe(idle);
			expect(watching.size).toBe(0);
		}
	});
});
