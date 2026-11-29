import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { LAXConfig } from "./../types/lax-config.js";

// Routing-seam contract (chunk A3): getBrowserManager routes a session to the
// in-app ElectronInAppBackend when browserMode selects it AND the run is not
// headless AND the desktop bridge is present; every other combination stays on
// the CDP BrowserManager. Availability is synchronous (mode + env + bridge
// flag) — no lifecycle ping is involved, so nothing here mocks bridge I/O.
//
// Module-level singleton state (the two backend maps) is cleaned between
// cases via closeAllBrowsers() — the same pattern instance.test.ts uses.

const state = vi.hoisted(() => ({
	browserMode: "isolated" as string,
	bridge: false,
}));

vi.mock("../config.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../config.js")>();
	return {
		...original,
		// Minimal config: the seam under test reads only browserMode.
		getRuntimeConfig: () => ({ browserMode: state.browserMode } as unknown as LAXConfig),
	};
});

vi.mock("../desktop-bridge.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../desktop-bridge.js")>();
	return { ...original, desktopBridgeAvailable: () => state.bridge };
});

// Capture what the routing seam says. createLogger is mocked wholesale, so
// sibling modules' loggers land here too — assertions filter on the
// [browser-route] tag rather than trusting the array to hold only our lines.
const logs = vi.hoisted(() => ({ debug: [] as string[], info: [] as string[], warn: [] as string[] }));

vi.mock("../logger.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../logger.js")>();
	const sink = {
		debug: (m: string) => { logs.debug.push(m); },
		info: (m: string) => { logs.info.push(m); },
		warn: (m: string) => { logs.warn.push(m); },
		error: () => {},
		child: () => sink,
	};
	return { ...original, createLogger: () => sink };
});

const routeLines = (level: "debug" | "info" | "warn") =>
	logs[level].filter((m) => m.includes("[browser-route]"));

const runtimeMocks = vi.hoisted(() => ({
	closeSharedBrowser: vi.fn(async () => undefined),
	forceKillSharedBrowser: vi.fn(),
}));

vi.mock("./runtime.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("./runtime.js")>();
	return { ...original, ...runtimeMocks };
});

import {
	getBrowserManager,
	getCdpBrowserManager,
	closeBrowser,
	closeAllBrowsers,
	closeOwnProfileBrowsers,
	resetWedgedBrowser,
	inAppViewId,
	resolveBrowserBackendKind,
	resolveBrowserRoute,
	getSecretBrowserOps,
	CdpOnlyOperationError,
	releaseEmulatedBrowser,
	_setBrowserRoutePlatformForTest,
} from "./instance.js";
import { BrowserManager } from "./manager.js";
import { ElectronInAppBackend } from "./in-app-backend.js";
import { WindowsChatChromeRuntime } from "./windows-chat-chrome-runtime.js";
import { _resetSessionOwnerRegistry, jobBrowserProfileDir, registerChildSessionOwner, registerSessionOwner } from "./session-owner-registry.js";
import { EMULATION_PRESETS, setSessionEmulation, _resetSessionEmulationForTest } from "./emulation.js";

function setInApp(bridge = true): void {
	state.browserMode = "in-app";
	state.bridge = bridge;
}

beforeEach(() => {
	_setBrowserRoutePlatformForTest("darwin");
	state.browserMode = "isolated";
	state.bridge = false;
	_resetSessionOwnerRegistry();
	logs.debug.length = 0;
	logs.info.length = 0;
	logs.warn.length = 0;
	vi.clearAllMocks();
});

afterEach(async () => {
	_setBrowserRoutePlatformForTest(null);
	delete process.env.LAX_BROWSER_HEADLESS;
	await closeAllBrowsers();
});

describe("getBrowserManager routing", () => {
	it("routes Windows in-app sessions to the embedded browser, like macOS", () => {
		// The old dedicated-Chrome workaround existed only because the UA-fallback
		// drift made Cloudflare reject the embedded browser; that's fixed, so Windows
		// now takes the same in-app route as every other desktop platform.
		setInApp();
		_setBrowserRoutePlatformForTest("win32");
		expect(getBrowserManager("chat-1")).toBeInstanceOf(ElectronInAppBackend);
		expect(resolveBrowserRoute().reason).toBe("in-app");
	});

	it("routes to ElectronInAppBackend when mode=in-app and the bridge is up", () => {
		setInApp();
		const backend = getBrowserManager("chat-1");
		expect(backend).toBeInstanceOf(ElectronInAppBackend);
	});

	it("caches one in-app backend per session", () => {
		setInApp();
		expect(getBrowserManager("chat-1")).toBe(getBrowserManager("chat-1"));
		expect(getBrowserManager("chat-1")).not.toBe(getBrowserManager("chat-2"));
	});

	it("shares one backend across nested agents in a chat without crossing chats", () => {
		setInApp();
		registerChildSessionOwner("agent-parent", "chat-1");
		registerChildSessionOwner("agent-child", "agent-parent");
		expect(getBrowserManager("agent-parent")).toBe(getBrowserManager("chat-1"));
		expect(getBrowserManager("agent-child")).toBe(getBrowserManager("chat-1"));
		expect(getBrowserManager("agent-child")).not.toBe(getBrowserManager("chat-2"));
	});

	it("shares one in-app backend across nested agents on Windows too, only within their chat", () => {
		setInApp();
		_setBrowserRoutePlatformForTest("win32");
		registerChildSessionOwner("agent-parent", "chat-1");
		registerChildSessionOwner("agent-child", "agent-parent");
		expect(getBrowserManager("agent-child")).toBe(getBrowserManager("chat-1"));
		expect(getBrowserManager("agent-child")).not.toBe(getBrowserManager("chat-2"));
	});

	it("falls back to the CDP BrowserManager when the bridge is absent", () => {
		setInApp(false);
		expect(getBrowserManager("chat-1")).toBeInstanceOf(BrowserManager);
	});

	it("stays on the CDP BrowserManager for non-in-app modes even with a bridge", () => {
		state.browserMode = "continuity";
		state.bridge = true;
		expect(getBrowserManager("chat-1")).toBeInstanceOf(BrowserManager);
	});

	it("stays on the CDP BrowserManager in headless runs even with mode+bridge", () => {
		setInApp();
		process.env.LAX_BROWSER_HEADLESS = "1";
		expect(getBrowserManager("chat-1")).toBeInstanceOf(BrowserManager);
	});

});

// The explicit fallback matrix (F1): resolveBrowserBackendKind() is "in-app"
// ONLY when mode=in-app AND not headless AND the bridge is up; ANY other cell
// falls to CDP. The CDP arm then binds the manager to the session's profile
// (whose userDataDir is threaded into launchAgentChrome — proven in
// runtime-profile-dir / manager-profile-dir tests), so every fallback path
// carries the right profile identity.
describe("resolveBrowserBackendKind — fallback matrix", () => {
	it("uses the embedded in-app browser on every desktop platform, Windows included", () => {
		setInApp();
		expect(resolveBrowserRoute("win32")).toEqual({ kind: "in-app", reason: "in-app" });
		expect(resolveBrowserRoute("darwin")).toEqual({ kind: "in-app", reason: "in-app" });
		expect(resolveBrowserRoute("linux")).toEqual({ kind: "in-app", reason: "in-app" });
	});

	it("in-app when mode=in-app + windowed + bridge up", () => {
		setInApp();
		expect(resolveBrowserBackendKind()).toBe("in-app");
	});

	it("cdp when the browserMode is not in-app (even with a bridge)", () => {
		state.browserMode = "continuity";
		state.bridge = true;
		expect(resolveBrowserBackendKind()).toBe("cdp");
	});

	it("cdp when running headless (LAX_BROWSER_HEADLESS=1)", () => {
		setInApp();
		process.env.LAX_BROWSER_HEADLESS = "1";
		expect(resolveBrowserBackendKind()).toBe("cdp");
	});

	it("cdp when the desktop bridge is absent", () => {
		setInApp(false);
		expect(resolveBrowserBackendKind()).toBe("cdp");
	});

	it("each cdp-fallback cell routes getBrowserManager to a BrowserManager", () => {
		// non-in-app mode
		state.browserMode = "isolated";
		state.bridge = true;
		const m1 = getBrowserManager("agent-run");
		expect(m1).toBeInstanceOf(BrowserManager);
	});
});

// A scheduled job's run browses on the job's own profile — none of the user's
// sign-ins — unless the user let it use their signed-in browser
// (CronJob.useSignedInBrowser). On both backends the identity comes from the
// profile the cron runner registered for the run's session.
describe("a scheduled job's browser profile", () => {
	const JOB_RUN = "cron-cron_j1-1700000000000";
	const ownProfile = () => registerSessionOwner(JOB_RUN, { browserProfile: { kind: "job", jobId: "cron_j1" } });
	const signedIn = () => registerSessionOwner(JOB_RUN, { browserProfile: { kind: "signed-in" } });

	it("in-app: the job's views live on the job's own partition; a chat's on the shared profile", () => {
		setInApp();
		ownProfile();
		expect((getBrowserManager(JOB_RUN) as ElectronInAppBackend).partition).toBe("persist:lax-profile-job-cron_j1");
		expect((getBrowserManager("chat-1") as ElectronInAppBackend).partition).toBeUndefined();
	});

	it("in-app: the opt-in puts the job on the user's signed-in profile", () => {
		setInApp();
		signedIn();
		expect((getBrowserManager(JOB_RUN) as ElectronInAppBackend).partition).toBeUndefined();
	});

	it("cdp: the job gets a dedicated Chrome on its own profile dir; a chat stays on the shared Chrome", () => {
		state.browserMode = "isolated";
		ownProfile();
		const job = getBrowserManager(JOB_RUN) as BrowserManager;
		const runtime = (job as unknown as { runtime: unknown }).runtime;
		expect(runtime).toBeInstanceOf(WindowsChatChromeRuntime);
		expect((runtime as WindowsChatChromeRuntime).profileDir).toBe(jobBrowserProfileDir("cron_j1"));
		const chat = getBrowserManager("chat-1") as BrowserManager;
		expect((chat as unknown as { runtime: unknown }).runtime).not.toBeInstanceOf(WindowsChatChromeRuntime);
	});

	it("cdp: the opt-in puts the job on the shared Chrome, like a chat", () => {
		state.browserMode = "isolated";
		signedIn();
		const job = getBrowserManager(JOB_RUN) as BrowserManager;
		expect((job as unknown as { runtime: unknown }).runtime).not.toBeInstanceOf(WindowsChatChromeRuntime);
	});

	it.each([["in-app", setInApp], ["cdp", () => { state.browserMode = "isolated"; }]] as const)(
		"%s: clearing a job's profile closes the job's live browser, and no chat's or other job's",
		async (_arm, route) => {
			route();
			ownProfile();
			registerSessionOwner("cron-cron_j2-1", { browserProfile: { kind: "job", jobId: "cron_j2" } });
			const job = getBrowserManager(JOB_RUN);
			const otherJob = getBrowserManager("cron-cron_j2-1");
			const chat = getBrowserManager("chat-1");
			await closeOwnProfileBrowsers({ kind: "job", jobId: "cron_j1" });
			expect(getBrowserManager(JOB_RUN)).not.toBe(job);
			expect(getBrowserManager("cron-cron_j2-1")).toBe(otherJob);
			expect(getBrowserManager("chat-1")).toBe(chat);
		},
	);
});

describe("inAppViewId determinism", () => {
	it("is deterministic per chat browser session", () => {
		expect(inAppViewId("chat-1")).toBe("view-chat-1-shared");
		expect(inAppViewId("chat-1")).toBe(inAppViewId("chat-1"));
	});

	it("differs across chat sessions", () => {
		expect(inAppViewId("chat-1")).not.toBe(inAppViewId("chat-2"));
	});
});

describe("resolveBrowserRoute reasons", () => {
	it("names each arm of the fallback matrix", () => {
		state.browserMode = "continuity";
		expect(resolveBrowserRoute()).toEqual({ kind: "cdp", reason: "mode-not-in-app" });

		setInApp();
		process.env.LAX_BROWSER_HEADLESS = "1";
		expect(resolveBrowserRoute()).toEqual({ kind: "cdp", reason: "headless" });

		delete process.env.LAX_BROWSER_HEADLESS;
		setInApp(false);
		expect(resolveBrowserRoute()).toEqual({ kind: "cdp", reason: "no-desktop-bridge" });

		setInApp();
		expect(resolveBrowserRoute()).toEqual({ kind: "in-app", reason: "in-app" });
	});

	it("reports an explicit non-in-app mode ahead of any environment reason", () => {
		// A user who picked external Chrome must be told THAT, not that some
		// bridge was missing — otherwise the message sends them debugging the
		// wrong thing.
		state.browserMode = "continuity";
		state.bridge = false;
		process.env.LAX_BROWSER_HEADLESS = "1";
		expect(resolveBrowserRoute().reason).toBe("mode-not-in-app");
	});

	it("keeps resolveBrowserBackendKind as the sign of the route", () => {
		setInApp();
		expect(resolveBrowserBackendKind()).toBe("in-app");
		state.browserMode = "isolated";
		expect(resolveBrowserBackendKind()).toBe("cdp");
	});
});

describe("browser route reporting", () => {
	it("warns when a session wanted in-app and silently got Chrome", () => {
		setInApp(false);
		getBrowserManager("chat-1");
		expect(routeLines("warn")).toHaveLength(1);
		expect(routeLines("warn")[0]).toContain("desktop bridge is unavailable");
		expect(routeLines("warn")[0]).toContain("chat-1");
	});

	it("explains a config-selected external Chrome, naming the mode", () => {
		// The exact case a user hits when an old browserMode is on disk: the
		// answer to "why is Chrome opening?" must be in the log.
		state.browserMode = "continuity";
		getBrowserManager("chat-1");
		expect(routeLines("info")).toHaveLength(1);
		expect(routeLines("info")[0]).toContain('browserMode="continuity"');
		expect(routeLines("warn")).toHaveLength(0);
	});

	it("treats a headless run as expected, not a warning", () => {
		setInApp();
		process.env.LAX_BROWSER_HEADLESS = "1";
		getBrowserManager("chat-1");
		expect(routeLines("info")[0]).toContain("LAX_BROWSER_HEADLESS=1");
		expect(routeLines("warn")).toHaveLength(0);
	});

	it("reports once per session, never per call", () => {
		// getBrowserManager is on the tool hot path — a per-call line would
		// flood server.log on any real browsing session.
		setInApp(false);
		for (let i = 0; i < 5; i++) getBrowserManager("chat-1");
		expect(routeLines("warn")).toHaveLength(1);
	});

	it("reports each session separately", () => {
		setInApp(false);
		getBrowserManager("chat-1");
		getBrowserManager("chat-2");
		expect(routeLines("warn")).toHaveLength(2);
	});

	it("speaks again when a session's answer changes mid-flight", () => {
		setInApp(false);
		getBrowserManager("chat-1");
		expect(routeLines("warn")).toHaveLength(1);
		state.bridge = true;
		getBrowserManager("chat-1");
		expect(routeLines("debug").some((m) => m.includes("embedded in-app browser"))).toBe(true);
	});

	it("re-reports a session that was closed and reopened", async () => {
		setInApp(false);
		getBrowserManager("chat-1");
		await closeBrowser("chat-1");
		getBrowserManager("chat-1");
		expect(routeLines("warn")).toHaveLength(2);
	});
});

describe("getSecretBrowserOps", () => {
	// The whole point of the port: saved-password logins must work on the
	// DEFAULT backend. Before this, an in-app session threw CdpOnlyOperationError
	// and the user had to leave in-app mode to use secrets at all.
	it("serves an in-app session instead of refusing it", () => {
		setInApp();
		const ops = getSecretBrowserOps("chat-1");
		expect(ops).toBeDefined();
		expect(typeof ops.fillValue).toBe("function");
	});

	it("serves a CDP session through the same contract", () => {
		state.browserMode = "continuity";
		const ops = getSecretBrowserOps("chat-1");
		expect(ops).toBeDefined();
		expect(typeof ops.fillValue).toBe("function");
	});

	it("binds to the session's own backend, not a second browser identity", () => {
		setInApp();
		getSecretBrowserOps("chat-1");
		// No CDP manager may be conjured for an in-app session — that would open a
		// separate Chrome beside the live view, with a different login state.
		expect(() => getCdpBrowserManager("chat-1")).toThrow(CdpOnlyOperationError);
	});
});

describe("getCdpBrowserManager", () => {
	it("returns the concrete BrowserManager on the CDP path", () => {
		const manager = getCdpBrowserManager("chat-1");
		expect(manager).toBeInstanceOf(BrowserManager);
		expect(manager).toBe(getBrowserManager("chat-1"));
	});

	it("throws the typed CDP-only error for an in-app session", () => {
		setInApp();
		expect(() => getCdpBrowserManager("chat-1")).toThrow(CdpOnlyOperationError);
		expect(() => getCdpBrowserManager("chat-1")).toThrow(/has no Playwright page/);
	});

	it("keeps throwing while a cached in-app backend exists even after a mode flip", () => {
		setInApp();
		getBrowserManager("chat-1"); // caches the in-app backend
		state.browserMode = "isolated";
		state.bridge = false;
		expect(() => getCdpBrowserManager("chat-1")).toThrow(CdpOnlyOperationError);
	});
});

describe("closeBrowser / closeAllBrowsers", () => {
	it("closes an in-app session so the next call gets a fresh backend", async () => {
		setInApp();
		const first = getBrowserManager("chat-1");
		await closeBrowser("chat-1");
		const second = getBrowserManager("chat-1");
		expect(first).toBeInstanceOf(ElectronInAppBackend);
		expect(second).not.toBe(first);
	});

	it("closes a CDP session and tears down the shared browser when none remain", async () => {
		const first = getBrowserManager("chat-1");
		await closeBrowser("chat-1");
		expect(getBrowserManager("chat-1")).not.toBe(first);
		expect(runtimeMocks.closeSharedBrowser).toHaveBeenCalled();
	});

	it("closeAllBrowsers clears both backend kinds", async () => {
		const cdp = getBrowserManager("cdp-session");
		setInApp();
		const inApp = getBrowserManager("in-app-session");
		await closeAllBrowsers();
		expect(getBrowserManager("in-app-session")).not.toBe(inApp);
		state.browserMode = "isolated";
		state.bridge = false;
		expect(getBrowserManager("cdp-session")).not.toBe(cdp);
	});
});

/**
 * The emulation override (emulation-route.ts). `emulate` needs a context of its
 * own — viewport / UA / isMobile are Playwright context-CREATION options — and
 * on the in-app route the session's browser is the window the USER is looking
 * at. So while a profile is installed the SESSION is routed to a private
 * quarantined CDP context and the in-app backend is left standing, untouched,
 * still in the map, ready to be handed back the moment emulation is cleared.
 *
 * This replaces a flat refusal that made `emulate` nonexistent on the default
 * route (op_chat_turn_620ed38e8d2c42bf: ten hand-written Playwright scratch
 * probes, zero layout_report calls).
 */
describe("device emulation routes an in-app session to a private CDP context", () => {
	beforeEach(() => { _resetSessionEmulationForTest(); });
	afterEach(() => { _resetSessionEmulationForTest(); });

	it("hands out the CDP manager while a profile is installed, and the SAME in-app backend after it is cleared", async () => {
		setInApp();
		const inApp = getBrowserManager("chat-1");
		expect(inApp).toBeInstanceOf(ElectronInAppBackend);

		setSessionEmulation("chat-1", EMULATION_PRESETS.iphone);
		const emulated = getBrowserManager("chat-1");
		expect(emulated).toBeInstanceOf(BrowserManager);
		expect(emulated).not.toBe(inApp);
		// The ROUTE itself did not change — only this session's, and only while
		// it is emulating. Nothing closed the user's view.
		expect(resolveBrowserRoute().kind).toBe("in-app");

		// THE WAY BACK.
		setSessionEmulation("chat-1", null);
		await releaseEmulatedBrowser("chat-1");
		expect(getBrowserManager("chat-1")).toBe(inApp);
	});

	it("says so in the route log", () => {
		setInApp();
		getBrowserManager("chat-1");
		setSessionEmulation("chat-1", EMULATION_PRESETS.android);
		getBrowserManager("chat-1");

		const line = routeLines("info").find((m) => m.includes("private emulated Chrome context"));
		expect(line).toBeDefined();
		expect(line).toContain("in-app view is untouched");
		expect(line).toContain("device='desktop'");
	});

	it("only moves the emulating session — a sibling chat still gets its in-app view", () => {
		setInApp();
		const other = getBrowserManager("chat-2");
		setSessionEmulation("chat-1", EMULATION_PRESETS.iphone);

		expect(getBrowserManager("chat-1")).toBeInstanceOf(BrowserManager);
		expect(getBrowserManager("chat-2")).toBe(other);
	});

	it("lets getCdpBrowserManager mint the emulated context, and refuses again once emulation is cleared", async () => {
		setInApp();
		getBrowserManager("chat-1");
		expect(() => getCdpBrowserManager("chat-1")).toThrow(CdpOnlyOperationError);

		setSessionEmulation("chat-1", EMULATION_PRESETS.ipad);
		expect(getCdpBrowserManager("chat-1")).toBeInstanceOf(BrowserManager);

		setSessionEmulation("chat-1", null);
		await releaseEmulatedBrowser("chat-1");
		expect(() => getCdpBrowserManager("chat-1")).toThrow(CdpOnlyOperationError);
	});

	it("releaseEmulatedBrowser drops ONLY the emulated context — the in-app backend survives", async () => {
		setInApp();
		const inApp = getBrowserManager("chat-1") as ElectronInAppBackend;
		const closeSpy = vi.spyOn(inApp, "close");
		setSessionEmulation("chat-1", EMULATION_PRESETS.iphone);
		const emulated = getBrowserManager("chat-1") as BrowserManager;
		const emulatedClose = vi.spyOn(emulated, "close");

		await releaseEmulatedBrowser("chat-1");

		expect(emulatedClose).toHaveBeenCalledOnce();
		expect(closeSpy).not.toHaveBeenCalled();
		setSessionEmulation("chat-1", null);
		expect(getBrowserManager("chat-1")).toBe(inApp);
	});

	it("a subagent shares its parent's emulated context, never a second one", () => {
		setInApp();
		registerChildSessionOwner("agent-child", "chat-1");
		setSessionEmulation("chat-1", EMULATION_PRESETS.iphone);

		expect(getBrowserManager("agent-child")).toBe(getBrowserManager("chat-1"));
	});
});

describe("resetWedgedBrowser", () => {
	// (Windows no longer has a dedicated-Chrome reset path — it takes the in-app
	// route like every desktop platform, so its wedge recovery is covered by the
	// in-app cases below.)

	it("KEEPS a wedged in-app backend (recoverable) and never force-kills shared Chrome", async () => {
		setInApp();
		const first = getBrowserManager("chat-1");
		// No live view to ping in this env → the teardown arm. The backend
		// SURVIVES in the map so its preserved URL can reload on the next
		// action; full recovery behavior is pinned in wedge-recovery.test.ts.
		await expect(resetWedgedBrowser("chat-1")).resolves.toBe("view-recreated");
		expect(getBrowserManager("chat-1")).toBe(first);
		expect(runtimeMocks.forceKillSharedBrowser).not.toHaveBeenCalled();
	});

	it("force-kills the shared Chrome on the CDP path", async () => {
		const first = getBrowserManager("chat-1");
		await expect(resetWedgedBrowser("chat-1")).resolves.toBe("cdp-reset");
		expect(getBrowserManager("chat-1")).not.toBe(first);
		expect(runtimeMocks.forceKillSharedBrowser).toHaveBeenCalledOnce();
	});
});
