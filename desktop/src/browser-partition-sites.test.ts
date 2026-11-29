// A profile's sign-ins, site by site: which hosts hold a cookie, and signing
// out of one site without touching the others.
import { describe, expect, it } from "vitest";
import { cookieHostsOf, hostIsUnder, signOutOfHosts, type CookieJar, type SiteCookie } from "./browser-partition-sites";

function jarOf(cookies: SiteCookie[]) {
	const removed: string[] = [];
	let flushed = 0;
	const jar: CookieJar = {
		get: async () => [...cookies],
		remove: async (url, name) => {
			removed.push(`${name}@${url}`);
			const at = cookies.findIndex((c) => c.name === name && url.includes((c.domain ?? "").replace(/^\./, "")));
			if (at >= 0) cookies.splice(at, 1);
		},
		flushStore: async () => { flushed++; },
	};
	return { jar, removed, flushed: () => flushed };
}

const COOKIES = (): SiteCookie[] => [
	{ name: "SID", domain: ".google.com", path: "/", secure: true },
	{ name: "GMAIL_AT", domain: "mail.google.com", path: "/mail", secure: true },
	{ name: "session", domain: ".github.com", path: "/", secure: true },
	{ name: "pref", domain: "notgoogle.com", path: "/", secure: false },
];

describe("which sites a profile is signed in to", () => {
	it("is every host that holds a cookie, once, without the leading dot", async () => {
		const { jar } = jarOf([...COOKIES(), { name: "NID", domain: ".google.com" }]);
		expect(await cookieHostsOf(jar)).toEqual(["github.com", "google.com", "mail.google.com", "notgoogle.com"]);
	});

	it("an empty profile is signed in to nothing", async () => {
		expect(await cookieHostsOf(jarOf([]).jar)).toEqual([]);
	});
});

describe("signing out of one site", () => {
	it("removes that site's cookies, on the host and everything under it, and no other site's", async () => {
		const cookies = COOKIES();
		const { jar, removed, flushed } = jarOf(cookies);
		const origins: string[] = [];
		const out = await signOutOfHosts(jar, async (origin) => { origins.push(origin); }, ["google.com"]);
		expect(out).toEqual(["google.com", "mail.google.com"]);
		expect(removed).toEqual(["SID@https://google.com/", "GMAIL_AT@https://mail.google.com/mail"]);
		expect(cookies.map((c) => c.name)).toEqual(["session", "pref"]);
		expect(origins).toEqual(expect.arrayContaining(["https://google.com", "http://google.com", "https://mail.google.com"]));
		expect(origins.some((o) => o.includes("github.com") || o.includes("notgoogle.com"))).toBe(false);
		expect(flushed()).toBe(1);
	});

	it("a host that only ends with the same letters is another site", () => {
		expect(hostIsUnder("notgoogle.com", "google.com")).toBe(false);
		expect(hostIsUnder("mail.google.com", "google.com")).toBe(true);
		expect(hostIsUnder("google.com", "google.com")).toBe(true);
		expect(hostIsUnder("google.com", "mail.google.com")).toBe(false);
	});

	it("clears what the site stored even when it holds no cookie", async () => {
		const origins: string[] = [];
		const out = await signOutOfHosts(jarOf([]).jar, async (origin) => { origins.push(origin); }, ["app.example.com"]);
		expect(out).toEqual([]);
		expect(origins).toEqual(["https://app.example.com", "http://app.example.com"]);
	});

	it("with no site named, touches nothing", async () => {
		const cookies = COOKIES();
		const { jar, removed, flushed } = jarOf(cookies);
		expect(await signOutOfHosts(jar, async () => { throw new Error("must not clear"); }, ["", "  "])).toEqual([]);
		expect(removed).toEqual([]);
		expect(cookies).toHaveLength(4);
		expect(flushed()).toBe(0);
	});
});
