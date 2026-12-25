import { describe, it, expect } from "vitest";
import {
	formatComposerText,
	buildComposerToolContent,
	COMPOSER_SITES,
	INSTAGRAM_COMPOSER_SELECTORS,
	TWITTER_COMPOSER_SELECTORS,
} from "../src/protocols/packs/composer-text.js";
import { formatCaptionForInstagram, instagramPost } from "../src/protocols/packs/instagram.js";
import { twitterPostMission } from "../src/protocols/packs/social.js";
import { createCoreProtocolTools } from "../src/protocols/index.js";

describe("formatComposerText", () => {
	it("normalizes CRLF/CR to LF", () => {
		expect(formatComposerText("a\r\nb\rc")).toBe("a\nb\nc");
	});

	it("collapses 3+ newlines to a double break", () => {
		expect(formatComposerText("a\n\n\n\nb")).toBe("a\n\nb");
	});

	it("leaves single and double breaks intact", () => {
		expect(formatComposerText("a\nb\n\nc")).toBe("a\nb\n\nc");
	});
});

describe("Instagram wrappers still delegate equivalently (regression)", () => {
	it("formatCaptionForInstagram === formatComposerText", () => {
		const samples = ["a\r\nb", "x\n\n\n\ny", "clean\ntext"];
		for (const s of samples) {
			expect(formatCaptionForInstagram(s)).toBe(formatComposerText(s));
		}
	});

	// FROZEN golden snapshot of the historical Instagram selector list (verified
	// against `git show HEAD:src/protocols/packs/instagram.ts`). A dropped or
	// reordered selector — which would silently break caption insertion on
	// Instagram — fails here. Order matters: querySelector tries them in turn.
	it("INSTAGRAM_COMPOSER_SELECTORS matches the frozen golden list", () => {
		expect(INSTAGRAM_COMPOSER_SELECTORS).toEqual([
			"textarea",
			'[contenteditable="true"]',
			'[role="textbox"]',
			'[aria-label="Write a caption..."]',
			'[aria-label*="caption"]',
			'div[data-lexical-editor="true"]',
		]);
	});

	it("Twitter set keeps tweetTextarea_0", () => {
		expect(TWITTER_COMPOSER_SELECTORS).toContain('[data-testid="tweetTextarea_0"]');
		expect(TWITTER_COMPOSER_SELECTORS).toContain('div[data-lexical-editor="true"]');
	});
});

describe("buildComposerToolContent — generic tool helper", () => {
	it("gives the text, its limits and the way in for twitter", () => {
		const out = buildComposerToolContent("twitter", "hello\nworld");
		expect(out).not.toBeNull();
		expect(out).toContain("X / Twitter");
		expect(out).toContain("hello\nworld");
		expect(out).toContain('[data-testid="tweetTextarea_0"]');
	});

	it("does the same for instagram (case-insensitive)", () => {
		const out = buildComposerToolContent("Instagram", "cap");
		expect(out).toContain("Instagram");
		expect(out).toContain("/2200");
	});

	it("returns null for an unknown site", () => {
		expect(buildComposerToolContent("myspace", "x")).toBeNull();
	});

	it("warns when over the character limit", () => {
		const out = buildComposerToolContent("twitter", "x".repeat(300));
		expect(out).toContain("limit: 280");
	});
});

// evaluate only reads a page, so a protocol that sends the agent there to put
// text in sends it into a refusal; fill types the line breaks.
describe("a post's text goes in with fill, never a page script", () => {
	const tool = (name: string) => createCoreProtocolTools().find((t) => t.name === name)!;

	it.each([
		["protocol_format_composer", { site: "twitter", text: "hello\nworld" }],
		["protocol_format_composer", { site: "instagram", text: "hello\nworld" }],
		["protocol_format_caption", { caption: "hello\nworld" }],
	])("%s hands over text and no script", async (name, args) => {
		const { content } = await tool(name).execute(args);
		expect(content).toContain("hello\nworld");
		expect(content).toContain("'fill' action");
		expect(content).not.toMatch(/```js|document\.|execCommand/);
	});

	it.each([["Instagram", instagramPost], ["X", twitterPostMission]])("the %s protocol says so too", (_site, protocol) => {
		const steps = [...protocol.rules, ...protocol.steps.map((s) => s.instruction)].filter((t) => /'evaluate'|evaluation|injector/.test(t));
		expect(steps.length).toBeGreaterThan(0);
		for (const step of steps) expect(step).toMatch(/Do not use 'evaluate'/);
	});
});
