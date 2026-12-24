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

	it("drops the user name and password of an http(s) address", () => {
		expect(describeUrl("http://alice:hunter2@127.0.0.1:7007/x?token=S#f", APP)).toBe("app/x");
		expect(describeUrl("https://alice:hunter2@example.com/account", APP)).toBe("example.com");
	});

	it("never prints a scheme it does not know: it can be a user name or a token", () => {
		const typed = describeUrl("alice:hunter2@auth.example/cb?code=1", APP);
		expect(typed).toBe("other");
		expect(typed).not.toMatch(/alice|hunter2|auth\.example/i);
		const token = describeUrl("glpat-AbC123xyz:x@gitlab.example/r.git", APP);
		expect(token).toBe("other");
		expect(token).not.toMatch(/glpat|abc123xyz|gitlab/i);
		expect(describeUrl("myapp://cb?code=abc", APP)).toBe("other");
	});

	it("names a blob and never the address inside it", () => {
		const own = describeUrl("blob:http://alice:hunter2@127.0.0.1:7007/x?token=S#f", APP);
		expect(own).toBe("blob");
		expect(own).not.toMatch(/alice|hunter2|127\.0\.0\.1|token/);
		expect(describeUrl("blob:https://example.com/uuid", APP)).toBe("blob");
	});

	it.each([
		"about", "blob", "chrome", "chrome-error", "chrome-extension", "data", "devtools",
		"file", "javascript", "mailto", "tel", "view-source", "ws", "wss",
	])("names the known scheme %s and nothing after it", (scheme) => {
		expect(describeUrl(`${scheme}://secret/path?token=S`, APP)).toBe(scheme);
		expect(describeUrl(`${scheme.toUpperCase()}://secret/path?token=S`, APP)).toBe(scheme);
	});

	it("does not take an opaque address for the app's own while the splash, a data: page, is up", () => {
		const splashOrigin = new URL("data:text/html,splash").origin;
		expect(describeUrl("alice:hunter2@auth.example/cb", splashOrigin)).toBe("other");
		expect(describeUrl("data:text/html,private", splashOrigin)).toBe("data");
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
