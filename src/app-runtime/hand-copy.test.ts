/** A hand copy: what it may be a copy of, how it is cleaned and named, and that it says so in the server's words only. */
import { describe, expect, it } from "vitest";
import { isSentByApp } from "../chat-ws/app-message-text.js";
import { asHandCopy, handCopyAppId, handCopySourceOf, readHandCopySource, stampHandCopy } from "./hand-copy.js";
import { holdsScripts, isMockupPage, MOCKUP_APP_ID } from "./mockup-document.js";
import { mockupEditsMessage, readMockupEdits, readMockupNotes, readMockupView } from "./mockup-edits.js";

const PAGE = "<!DOCTYPE html><html><head><title>Scan Progress</title></head><body><h1>Clients</h1></body></html>";

describe("readHandCopySource", () => {
	it("takes an app by its folder name, and a page this computer serves", () => {
		expect(readHandCopySource({ app: "recipe-box" })).toEqual({ kind: "app", app: "recipe-box" });
		expect(readHandCopySource({ url: "http://localhost:5173/clients?tab=1#top" })).toEqual({ kind: "page", url: "http://localhost:5173/clients?tab=1" });
		expect(readHandCopySource({ url: "http://127.0.0.1:7007/apps/shop/" })).toEqual({ kind: "page", url: "http://127.0.0.1:7007/apps/shop/" });
	});

	it("refuses everything else", () => {
		for (const from of [
			null, {}, "http://localhost:5173/", { app: "../etc" }, { app: "" },
			{ url: "https://example.com/" }, { url: "http://example.com/" }, { url: "http://127.0.0.1:80@example.com/" },
			{ url: "http://user:pw@localhost:5173/" }, { url: "file:///C:/Users/x/index.html" }, { url: "javascript:alert(1)" },
			{ url: `http://localhost:5173/${"a".repeat(3000)}` },
		]) expect(readHandCopySource(from), JSON.stringify(from)).toBeNull();
	});
});

describe("handCopyAppId", () => {
	it("is one app folder per source", () => {
		const a = handCopyAppId({ kind: "page", url: "http://localhost:5173/clients" });
		expect(a).toMatch(/^by-hand-[0-9a-f]{12}$/);
		expect(MOCKUP_APP_ID.test(a)).toBe(true);
		expect(handCopyAppId({ kind: "page", url: "http://localhost:5173/clients" })).toBe(a);
		expect(handCopyAppId({ kind: "page", url: "http://localhost:5173/scans" })).not.toBe(a);
		expect(handCopyAppId({ kind: "app", app: "clients" })).not.toBe(a);
	});
});

describe("asHandCopy", () => {
	// An address with what an attribute must escape, as the URL parser writes it.
	const source = readHandCopySource({ url: "http://localhost:5173/clients?a=1&b=<2>" })!;

	it("is a mockup that says what it is a copy of, titled as a copy", () => {
		const copy = asHandCopy(PAGE, source, "Scan <b>Progress</b>");
		expect(isMockupPage(copy)).toBe(true);
		expect(handCopySourceOf(copy)).toEqual(source);
		expect(copy).toContain("<title>Hand edits: Scan b Progress /b</title>");
		expect(copy).not.toContain("<title>Scan Progress</title>");
		expect(copy).toContain("<h1>Clients</h1>");
	});

	it("leaves nothing that runs or loads", () => {
		const copy = asHandCopy(
			`<html><head><base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/a.css"><meta http-equiv="refresh" content="0;url=https://evil.example/">` +
			`<script>steal()</script></head><body onload="steal()"><a href="javascript:steal()" onclick='steal()'>Go</a>` +
			`<img src=x onerror=steal()><iframe src="https://evil.example/"></iframe><form action=" javascript:steal()"><p>Turn it on = off</p></form></body></html>`,
			source, "x",
		);
		expect(holdsScripts(copy)).toBe(false);
		expect(copy).not.toMatch(/steal|evil\.example|<base|<link|<iframe|http-equiv/i);
		// Words that only look like a handler are the page's text and stay.
		expect(copy).toContain("<p>Turn it on = off</p>");
		expect(copy).toContain(">Go</a>");
	});

	it("does not take the page's word for what it is a copy of", () => {
		const lying = PAGE.replace("<head>", '<head><meta name="lax-copy-of" content="app:someone-elses-app">');
		expect(handCopySourceOf(asHandCopy(lying, source, ""))).toEqual(source);
		expect(handCopySourceOf(stampHandCopy(lying, { kind: "app", app: "mine" }))).toEqual({ kind: "app", app: "mine" });
		expect(stampHandCopy(lying, source).match(/lax-copy-of/g)).toHaveLength(1);
	});

	it("reads a page with no stamp, or a stamp that names nothing allowed, as no copy", () => {
		expect(handCopySourceOf(PAGE)).toBeNull();
		expect(handCopySourceOf('<meta name="lax-copy-of" content="page:https://example.com/">')).toBeNull();
		expect(handCopySourceOf('<meta name="lax-copy-of" content="app:../x">')).toBeNull();
	});
});

describe("the message a hand copy's edits make", () => {
	const message = (copyOf: Parameters<typeof mockupEditsMessage>[0]["copyOf"], edits: unknown) => mockupEditsMessage({
		app: "by-hand-0123456789ab", path: "workspace/apps/by-hand-0123456789ab/index.html", view: readMockupView({ name: "desktop", width: 1280, height: 800 }),
		edits: readMockupEdits(edits), notes: readMockupNotes({}), copyOf,
	});
	const retyped = [{ kind: "text", selector: "h1", before: "Clients", after: "Members", width: 1280 }];

	it("sends the edits to the real source, and calls the saved page a copy", () => {
		const text = message({ kind: "page", url: "http://localhost:5173/clients" }, retyped);
		expect(isSentByApp(text)).toBe(true);
		expect(text).toContain("I edited a copy of the page http://localhost:5173/clients (this computer serves it) by hand and pressed Save and send: 1 edit");
		expect(text).toContain("Make these edits in its real source");
		expect(text).toContain("It is not a file to build from or to put in the app.");
		expect(text).toContain("find what draws that element in the source");
		expect(text).toContain('1. retyped `h1`: "Clients" → "Members"');
		expect(text).not.toContain("Build from the saved page");
	});

	it("names an app by its folder", () => {
		expect(message({ kind: "app", app: "recipe-box" }, retyped)).toContain('a copy of the app "recipe-box" (workspace/apps/recipe-box)');
	});

	it("asks for nothing when nothing was changed", () => {
		const text = message({ kind: "app", app: "recipe-box" }, []);
		expect(text).toContain("no edits");
		expect(text).toContain("I changed nothing in it.");
		expect(text).not.toContain("Make these edits");
	});

	it("still tells a mockup the agent wrote to be built from", () => {
		expect(message(null, retyped)).toContain("Build from the saved page and keep what I changed");
	});
});
