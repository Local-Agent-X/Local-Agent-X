/**
 * Text for a social site's rich-text composer (Instagram, X/Twitter): line
 * breaks normalized, length checked against the site's limit, and how to put it
 * in. The browser's `fill` action inserts it, typing each line break the way a
 * person does (src/browser/in-app-actions.ts, actions.ts). A page script is not
 * a way in: `evaluate` only inspects.
 *
 * A new site = a selector list and an entry in COMPOSER_SITES.
 */

/**
 * Normalize composer text: CRLF/CR → LF, collapse 3+ blank lines to a double
 * break (composers ignore excessive spacing anyway). This is the generalized
 * form of the old `formatCaptionForInstagram`.
 */
export function formatComposerText(text: string): string {
	let clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	clean = clean.replace(/\n{3,}/g, "\n\n");
	return clean;
}

/**
 * How many hashtags a text holds: a # (or fullwidth ＃) with a letter, digit or
 * underscore of any script right after it. A mark there belongs to the sign, not
 * to a word: the keycap emoji #️⃣ is a # and two marks.
 */
export function countHashtags(text: string): number {
	return (text.match(/[#＃][\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*/gu) || []).length;
}

// ── Site selector lists ──────────────────────────────────────────

/** Instagram caption composer selectors (order matters — most specific last). */
export const INSTAGRAM_COMPOSER_SELECTORS = [
	"textarea",
	'[contenteditable="true"]',
	'[role="textbox"]',
	'[aria-label="Write a caption..."]',
	'[aria-label*="caption"]',
	'div[data-lexical-editor="true"]',
];

/** X/Twitter tweet composer (Lexical editor). */
export const TWITTER_COMPOSER_SELECTORS = [
	'[data-testid="tweetTextarea_0"]',
	'[data-testid="tweetTextarea_0"] [data-lexical-editor="true"]',
	'[role="textbox"][data-testid="tweetTextarea_0"]',
	'div[data-lexical-editor="true"]',
	'[contenteditable="true"]',
	'[role="textbox"]',
];

// ── Site registry ────────────────────────────────────────────────
export interface ComposerSite {
	/** Human label for the tool output. */
	label: string;
	/** Where the composer's text box is; the first that exists is it. */
	selectors: string[];
	/** Optional character limit for a warning in the tool output. */
	charLimit?: number;
}

export const COMPOSER_SITES: Record<string, ComposerSite> = {
	instagram: { label: "Instagram", selectors: INSTAGRAM_COMPOSER_SELECTORS, charLimit: 2200 },
	twitter: { label: "X / Twitter", selectors: TWITTER_COMPOSER_SELECTORS, charLimit: 280 },
	x: { label: "X / Twitter", selectors: TWITTER_COMPOSER_SELECTORS, charLimit: 280 },
};

/** How to put formatted text into a site's composer, for a tool's output. */
export function composerInsertSteps(cfg: ComposerSite): string {
	return [
		`## To insert into ${cfg.label}:`,
		"Take a snapshot, then use the browser 'fill' action on the composer's text box, by its ref, with the whole formatted text above in one call. Line breaks are kept. Do not use 'evaluate': it can only read a page.",
		`The text box is the first of these the page has: ${cfg.selectors.join(" , ")}`,
		"",
		"⚠️ After inserting, ALWAYS take a snapshot to verify the text appears exactly ONCE and is properly formatted.",
	].join("\n");
}

/** What `protocol_format_composer` returns for a site: the formatted text, its
 *  length against the limit, and the steps to insert it; null for an unknown site. */
export function buildComposerToolContent(site: string, rawText: string): string | null {
	const key = site.trim().toLowerCase();
	const cfg = COMPOSER_SITES[key];
	if (!cfg) return null;

	const formatted = formatComposerText(rawText);
	const charCount = formatted.length;
	const hashtagCount = countHashtags(formatted);
	const warnings: string[] = [];
	if (cfg.charLimit && charCount > cfg.charLimit) {
		warnings.push(`⚠️ Text is ${charCount} chars (${cfg.label} limit: ${cfg.charLimit})`);
	}

	return [
		`## Formatted text for ${cfg.label}:`,
		"```",
		formatted,
		"```",
		`Characters: ${charCount}${cfg.charLimit ? `/${cfg.charLimit}` : ""} | Hashtags: ${hashtagCount}`,
		warnings.length ? warnings.join("\n") : "✅ Within limits",
		"",
		composerInsertSteps(cfg),
	].join("\n");
}
