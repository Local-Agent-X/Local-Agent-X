// The app never runs with Chromium's sandbox off on Linux: a --no-sandbox start
// shows why, with the remedy, and quits; it is never relaunched either way.
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	ready: [] as Array<() => void>,
	dialogs: [] as Array<{ type: string; message: string; detail: string; buttons: string[] }>,
	exits: [] as number[],
	relaunches: 0,
}));

vi.mock("electron", () => ({
	app: {
		once: (name: string, fn: () => void) => { if (name === "ready") h.ready.push(fn); },
		exit: (code: number) => { h.exits.push(code); },
		relaunch: () => { h.relaunches += 1; },
		commandLine: { hasSwitch: () => false },
	},
	dialog: { showMessageBoxSync: (options: (typeof h.dialogs)[number]) => { h.dialogs.push(options); return 0; } },
}));

import { APPARMOR_PROFILE_TARGET, apparmorProfileCommands, linuxInstallLayout } from "./contract/linux-install";
import {
	linuxSandboxRefusal,
	refuseUnsandboxedLinuxStart,
	type LinuxSandboxFacts,
} from "./linux-sandbox-check";

const SOURCE = "/home/ada/.local/share/local-agent-x/local-agent-x.apparmor";
const facts = (over: Partial<LinuxSandboxFacts> = {}): LinuxSandboxFacts => ({
	platform: "linux",
	sandboxDisabled: true,
	apparmorRestricted: false,
	apparmorProfileInstalled: false,
	apparmorProfileSource: SOURCE,
	...over,
});

beforeEach(() => {
	h.ready = [];
	h.dialogs = [];
	h.exits = [];
	h.relaunches = 0;
});

describe("linuxSandboxRefusal", () => {
	it("starts normally on Linux with the sandbox on, AppArmor restriction or not", () => {
		expect(linuxSandboxRefusal(facts({ sandboxDisabled: false }))).toBeNull();
		expect(linuxSandboxRefusal(facts({ sandboxDisabled: false, apparmorRestricted: true }))).toBeNull();
	});

	it("does nothing on Windows or macOS, whatever the flags", () => {
		expect(linuxSandboxRefusal(facts({ platform: "win32" }))).toBeNull();
		expect(linuxSandboxRefusal(facts({ platform: "darwin" }))).toBeNull();
	});

	it("refuses --no-sandbox and says how to start the app properly", () => {
		const refusal = linuxSandboxRefusal(facts())!;
		expect(refusal.message).toBe("Local Agent X will not start with its sandbox turned off");
		expect(refusal.detail).toContain("--no-sandbox");
		expect(refusal.detail).toContain("menu entry its installer wrote");
		expect(refusal.detail).not.toContain("apparmor");
	});

	it("adds the AppArmor profile commands when the kernel restricts user namespaces", () => {
		const detail = linuxSandboxRefusal(facts({ apparmorRestricted: true }))!.detail;
		expect(detail).toContain("kernel.apparmor_restrict_unprivileged_userns=1");
		expect(detail).toContain(apparmorProfileCommands(SOURCE));
		expect(apparmorProfileCommands(SOURCE)).toBe(
			`sudo install -m 644 '${SOURCE}' ${APPARMOR_PROFILE_TARGET}\nsudo apparmor_parser -r ${APPARMOR_PROFILE_TARGET}`,
		);
	});

	it("points at the installer when it wrote no profile, and stays quiet once the profile is installed", () => {
		expect(linuxSandboxRefusal(facts({ apparmorRestricted: true, apparmorProfileSource: null }))!.detail).toContain("Re-run the installer");
		const detail = linuxSandboxRefusal(facts({ apparmorRestricted: true, apparmorProfileInstalled: true }))!.detail;
		expect(detail).not.toContain("apparmor_parser");
	});

	it("names the profile the installer writes, from the layout the installer reads too", () => {
		expect(linuxInstallLayout("/home/ada").apparmorProfile).toBe(join("/home/ada", ".local", "share", "local-agent-x", "local-agent-x.apparmor"));
	});
});

describe("refuseUnsandboxedLinuxStart", () => {
	it("on refusal: starts nothing, shows the dialog on ready, exits, never relaunches", () => {
		expect(refuseUnsandboxedLinuxStart(facts({ apparmorRestricted: true }))).toBe(true);
		expect(h.dialogs).toEqual([]);
		expect(h.ready).toHaveLength(1);
		h.ready[0]();
		expect(h.dialogs).toHaveLength(1);
		expect(h.dialogs[0]).toMatchObject({ type: "error", message: "Local Agent X will not start with its sandbox turned off", buttons: ["Quit"] });
		expect(h.dialogs[0].detail).toContain("apparmor_parser -r");
		expect(h.exits).toEqual([1]);
		expect(h.relaunches).toBe(0);
	});

	it("lets every other start through without a ready listener", () => {
		expect(refuseUnsandboxedLinuxStart(facts({ sandboxDisabled: false }))).toBe(false);
		expect(refuseUnsandboxedLinuxStart(facts({ platform: "win32" }))).toBe(false);
		expect(h.ready).toEqual([]);
	});
});
