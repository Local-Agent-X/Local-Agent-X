// @vitest-environment happy-dom
//
// The App IDE has one preview frame for every app. Leaving the IDE, or entering
// it for an app that does not exist yet (a Quick build), unloads the page the
// frame held, so the last app cannot report into the next app's chat. The IDE's
// page scripts are evaluated verbatim, in app.html's order, and driven by
// enterIdeView / exitIdeView and real MessageEvents from the frame's window.
// happy-dom does not navigate the frame: what is pinned is the address and
// srcdoc the shell gives it, and which messages the shell then takes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");

const ORIGINS: Record<string, string> = { alpha: "http://127.0.0.1:51300", beta: "http://127.0.0.1:51301" };
const PICK = { type: "lax-ide-pick", selector: "#buy", text: "Buy", dims: "10x20px" };
const ERROR = { type: "lax-ide-runtime-error", kind: "error", message: "boom", source: "app.js", line: 3, col: 7, stack: "" };

type Ide = {
	enterIdeView: (id: string, name: string, url: string | null, buildPrompt?: string) => void;
	exitIdeView: () => void;
	ideTogglePicker: () => void;
	ideDrainErrorsForAgent: () => string;
};

let ide: Ide;
let sent: Array<{ type: string; sessionId?: string }>;
let listeners: Array<[string, EventListener]>;

const frame = () => document.getElementById("ide-preview-frame") as HTMLIFrameElement;
const composer = () => document.getElementById("ide-chat-input") as HTMLTextAreaElement;
const bubbles = () => document.querySelectorAll("#ide-chat-messages .ide-runtime-error");
const forwarded = () => sent.filter((m) => m.type === "ide_runtime_error");

/** A message from the preview frame's window, as a page at `app`'s origin sends it. */
function post(app: string, data: unknown) {
	window.dispatchEvent(new MessageEvent("message", { data, origin: ORIGINS[app], source: frame().contentWindow }));
}

async function open(app: string) {
	ide.enterIdeView(app, app, `/apps/${app}/index.html`);
	await vi.waitFor(() => expect(frame().src.startsWith(`${ORIGINS[app]}/apps/${app}/`)).toBe(true));
}

const quickBuild = (app: string) => ide.enterIdeView(app, app, null, `make me ${app}`);

/** Layout for a page that has none, as in preview-picker-forged-pick.test.ts: the
 *  frame fills its place with nothing over it, so a pick refused is refused for its app. */
function layOutPage() {
	const box = { left: 300, top: 100, right: 1000, bottom: 700 };
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
		{ ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top } as DOMRect);
	Object.assign(document, { elementsFromPoint: () => [frame(), document.body] });
}

function expectNothingTakenFrom(app: string) {
	post(app, ERROR);
	expect.soft(bubbles()).toHaveLength(0);
	expect.soft(forwarded()).toEqual([]);
	expect.soft(ide.ideDrainErrorsForAgent()).toBe("");
	ide.ideTogglePicker();
	post(app, PICK);
	expect.soft(composer().value).toBe("");
}

beforeEach(() => {
	localStorage.clear();
	document.body.innerHTML = `<div id="apps-ide"><div id="ide-chat-messages"></div><textarea id="ide-chat-input"></textarea>
		<div id="ide-status-bar"></div><button class="ide-topbar-btn" onclick="ideTogglePicker()"></button>
		<iframe id="ide-preview-frame"></iframe></div>`;
	layOutPage();
	// The address is recorded, not fetched.
	let src = "";
	Object.defineProperty(frame(), "contentWindow", { value: Object.assign(new EventTarget(), { postMessage: () => {} }) });
	Object.defineProperty(frame(), "src", { get: () => src, set: (v: string) => { src = v; } });

	sent = [];
	const chatWs = {
		readyState: WebSocket.OPEN, addEventListener: () => {}, removeEventListener: () => {},
		send: (raw: string) => { sent.push(JSON.parse(raw)); },
	};
	Object.assign(window, { chatWs });
	listeners = [];
	const add = window.addEventListener.bind(window);
	const spy = vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener) => {
		listeners.push([type, fn]);
		add(type, fn);
	}) as typeof window.addEventListener);
	const files = ["shared-escape.js", "chat-tool-cards.js", "chat-helpers.js", "chat-uploads.js", "apps-ide-messaging.js", "apps-ide.js", "apps-ide-ws.js",
		"apps-ide-tools-files.js", "apps-ide-picker.js", "apps-ide-errors.js", "apps-ide-agents.js"];
	const none = async () => ({ ok: false, json: async () => ({}) });
	ide = new Function(
		"chatWs", "API", "AUTH_TOKEN", "fetch", "apiFetch", "isLaxAppOrigin", "agentFrameTargetFor", "loadApps",
		"laxProviderRegistry", "laxProviderOptions", "laxProviderModels", "thinkingPhrase",
		`${files.map(read).join("\n")}
		return { enterIdeView, exitIdeView, ideTogglePicker, ideDrainErrorsForAgent };`,
	)(
		chatWs, "", "", none, none,
		(origin: string) => Object.values(ORIGINS).includes(origin),
		async (url: string) => ({ src: ORIGINS[url.split("/")[2]] + url, ownOrigin: true }),
		() => {}, async () => ({}), () => [], () => ({}), () => "Working",
	) as Ide;
	spy.mockRestore();
});

afterEach(() => {
	ide.exitIdeView();
	for (const [type, fn] of listeners) window.removeEventListener(type, fn);
	Reflect.deleteProperty(window, "chatWs");
	Reflect.deleteProperty(document, "elementsFromPoint");
	vi.restoreAllMocks();
});

describe("a Quick build does not hear the app shown before it", () => {
	it("after leaving A: the frame is not A's, and A's error and pick are not taken", async () => {
		await open("alpha");
		ide.exitIdeView();
		quickBuild("beta");
		expectNothingTakenFrom("alpha");
		expect(frame().src).toBe("about:blank");
		expect(frame().getAttribute("srcdoc")).toContain("Waiting for build");
	});

	it("straight from A, without leaving the IDE first", async () => {
		await open("alpha");
		quickBuild("beta");
		expectNothingTakenFrom("alpha");
		expect(frame().src).toBe("about:blank");
		expect(frame().getAttribute("srcdoc")).toContain("Waiting for build");
	});
});

describe("leaving the IDE unloads its preview", () => {
	it("an open app is blanked", async () => {
		await open("alpha");
		ide.exitIdeView();
		expect(frame().src).toBe("about:blank");
	});

	it("a load still on its way when the IDE is left does not land in the hidden frame", async () => {
		ide.enterIdeView("alpha", "alpha", "/apps/alpha/index.html");
		ide.exitIdeView();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(frame().src).toBe("about:blank");
	});
});

describe("an app with an address still opens in the preview", () => {
	it("the same app loads again after leaving, and its errors and picks are taken", async () => {
		await open("alpha");
		ide.exitIdeView();
		await open("alpha");
		post("alpha", ERROR);
		expect(bubbles()).toHaveLength(1);
		expect(forwarded()).toMatchObject([{ sessionId: "ide-alpha" }]);
		ide.ideTogglePicker();
		post("alpha", PICK);
		expect(composer().value).toContain("`#buy`");
	});

	it("B opened after A shows B, and only B is heard", async () => {
		await open("alpha");
		await open("beta");
		post("alpha", ERROR);
		expect(bubbles()).toHaveLength(0);
		post("beta", ERROR);
		expect(bubbles()).toHaveLength(1);
	});

	// A frame ignores its src while it has a srcdoc.
	it.each([["after leaving the Quick build", true], ["straight from the Quick build", false]])("%s, no placeholder is left over it", async (_name, leave) => {
		quickBuild("beta");
		if (leave) ide.exitIdeView();
		await open("alpha");
		expect(frame().hasAttribute("srcdoc")).toBe(false);
	});
});
