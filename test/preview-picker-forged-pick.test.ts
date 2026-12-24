// @vitest-environment happy-dom
//
// A previewed app is not trusted: a script in it can post `lax-ide-pick` at any
// time. The shell (public/js/apps-ide-picker.js) lets a pick into the composer
// only while the user has Select on, for the app it was turned on for, with that
// preview on screen. The page scripts are evaluated verbatim against the markup
// app.html ships; messages are real MessageEvents from the frame's own window.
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
	const files = ["shared-escape.js", "chat-tool-cards.js", "apps-ide-messaging.js", "apps-ide.js", "apps-ide-ws.js", "apps-ide-tools-files.js",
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
	const add = window.addEventListener.bind(window);
	vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener) => {
		listeners.push([type, fn]);
		add(type, fn);
	}) as never);
	shell = loadShell();
});

afterEach(() => {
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
