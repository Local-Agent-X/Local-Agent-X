// The native-views.log line: which views sit on the main window, where, and
// which one would take a click — and never the token in an app URL's query.
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ webContents: { getFocusedWebContents: () => null } }));

import { describeStack, describeUrl } from "./native-view-log";

const APP = "http://127.0.0.1:7007";

describe("describeUrl", () => {
	it("keeps the path on the app's origin and drops the query", () => {
		expect(describeUrl(`${APP}/browser-chat.html?token=secret#x`, APP)).toBe("app/browser-chat.html");
	});

	it("keeps only the host of an outside page", () => {
		expect(describeUrl("https://example.com/account?code=abc", APP)).toBe("example.com");
	});

	it("names a blank or unparsable view", () => {
		expect(describeUrl("", APP)).toBe("blank");
		expect(describeUrl("about:blank", APP)).toBe("about");
	});
});

describe("describeStack", () => {
	it("marks the view that takes clicks and the one with focus", () => {
		const line = describeStack({ width: 1600, height: 1000, focus: "child-view" }, [
			{ url: "example.com", bounds: { x: 800, y: 40, width: 800, height: 960 }, visible: true, focused: false },
			{ url: "app/browser-chat.html", bounds: { x: 20, y: 600, width: 500, height: 380 }, visible: true, focused: true },
			{ url: "github.com", bounds: { x: 0, y: 0, width: 0, height: 0 }, visible: false, focused: false },
		]);
		expect(line).toBe(
			"window 1600x1000 focus:child-view views:3"
			+ " | #0 example.com 800,40 800x960 LIVE"
			+ " | #1 app/browser-chat.html 20,600 500x380 LIVE FOCUS"
			+ " | #2 github.com 0,0 0x0 hidden",
		);
	});

	it("reads plainly with nothing stacked", () => {
		expect(describeStack({ width: 1200, height: 800, focus: "app-page" }, []))
			.toBe("window 1200x800 focus:app-page views:0");
	});
});
