// A lost or ending sign-in reaches the user as a pinned inbox notice, which is
// what rings a phone that takes notices. Asked for 2026-12-03: a sign-out
// while away from home cut the user off with nothing telling them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../chat-ws/broadcast.js", () => ({ broadcastAll: vi.fn() }));

import { EventBus } from "../event-bus.js";
import { listInbox } from "../inbox/index.js";
import type { InboxItem } from "../inbox/types.js";
import { noteSignInEnding, noteSignInHealthy, noteSignInLost, type SignInProvider } from "./sign-in-notice.js";

let dir: string;
let prev: string | undefined;
const rang: InboxItem[] = [];
const listener = ({ item }: { item: InboxItem }) => { rang.push(item); };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "lax-sign-in-notice-"));
	prev = process.env.LAX_DATA_DIR;
	process.env.LAX_DATA_DIR = dir;
	rang.length = 0;
	EventBus.on("inbox:posted", listener);
});
afterEach(() => {
	EventBus.off("inbox:posted", listener);
	if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
	rmSync(dir, { recursive: true, force: true });
});

const open = () => listInbox().items.filter((i) => !i.resolvedAt);

const PROVIDER_NAMES: Array<{ provider: SignInProvider; product: string; company: string }> = [
	{ provider: "anthropic", product: "Claude", company: "Anthropic" },
	{ provider: "codex", product: "ChatGPT", company: "OpenAI" },
	{ provider: "xai", product: "Grok", company: "xAI" },
];
/** Which of the names the text mentions, each as a word of its own: no letter on either side. */
const namesIn = (text: string, names: string[]) => names.filter((n) => new RegExp(`(?<![A-Za-z])${n}(?![A-Za-z])`).test(text));
const productsIn = (text: string) => namesIn(text, PROVIDER_NAMES.map((p) => p.product));
const companiesIn = (text: string) => namesIn(text, PROVIDER_NAMES.map((p) => p.company));

describe("sign-in notices", () => {
	it.each<SignInProvider>(["anthropic", "codex", "xai"])("a lost %s sign-in is a pinned notice that rings once", async (provider) => {
		noteSignInLost(provider, 'refresh failed (400): {"error":"invalid_grant"}');
		noteSignInLost(provider, 'refresh failed (400): {"error":"invalid_grant"}');
		await Promise.resolve();
		expect(rang).toHaveLength(1);
		expect(rang[0]).toMatchObject({ kind: "notice", needsYou: true });
		expect(rang[0].title).toMatch(/signed out/);
	});

	describe.each(PROVIDER_NAMES)("the $provider notice names $product and $company, and no other provider's", ({ provider, product, company }) => {
		it.each([
			{ state: "lost", note: () => noteSignInLost(provider, "invalid_grant") },
			{ state: "ending", note: () => noteSignInEnding(provider, Date.now() + 9 * 60_000) },
		])("$state", ({ note }) => {
			note();
			const items = open();
			expect(items).toHaveLength(1);
			const { title, body } = items[0];
			expect(productsIn(title), title).toEqual([product]);
			expect(companiesIn(title), title).toEqual([company]);
			expect(productsIn(body), body).toEqual([product]);
			expect(companiesIn(body), body).toEqual([company]);
		});
	});

	it("an ending warning repeated on every renewal rings once", async () => {
		noteSignInEnding("anthropic", Date.now() + 9 * 60_000);
		noteSignInEnding("anthropic", Date.now() + 7 * 60_000);
		await Promise.resolve();
		expect(rang).toHaveLength(1);
		expect(rang[0].title).toMatch(/about to end/);
	});

	it("a healthy sign-in closes its own notices and no other provider's", () => {
		noteSignInLost("xai", "invalid_grant");
		noteSignInEnding("anthropic", Date.now() + 5 * 60_000);
		noteSignInHealthy("anthropic");
		expect(open().map((i) => i.title)).toEqual([expect.stringMatching(/^Grok .* is signed out$/)]);
	});
});
