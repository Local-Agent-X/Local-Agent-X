/**
 * A hand copy: the page the user is looking at, saved as a mockup so they can
 * change it by hand. The page is an app in the Preview or a page of this
 * computer in the Browser pane, either of them running scripts, which a mockup
 * cannot (mockup-document.ts). So the page is copied as it stands
 * (public/js/page-freeze.js), the copy is saved as its own mockup, and the
 * edits made to it are sent to the agent to make in the real source. The app
 * the copy was taken of is never written by any of this.
 *
 * A copy says what it is a copy of in one meta tag beside the mockup tag. The
 * server writes that tag and writes it again at every save, so what the edited
 * page claims about itself is never what the agent is told.
 */
import { createHash } from "node:crypto";
import { isLoopbackAppUrl } from "../desktop-contract/loopback-app-url.js";
import { cleanMockup, markAsMockup, MOCKUP_APP_ID } from "./mockup-document.js";

/** What a copy was taken of: a workspace app, or a page served on this computer. */
export type HandCopySource = { kind: "app"; app: string } | { kind: "page"; url: string };

const STAMP_RE = /<meta\b[^>]*\bname\s*=\s*["']?lax-copy-of\b[^>]*>\n?/gi;
const STAMP_VALUE_RE = /<meta\b[^>]*\bname\s*=\s*["']?lax-copy-of\b[^>]*\bcontent\s*=\s*"([^"]*)"/i;
const MOCKUP_TAG_RE = /<meta\b[^>]*\bname\s*=\s*["']?lax-mockup\b[^>]*>/i;
const URL_CHARS_MAX = 2000;
const TITLE_CHARS_MAX = 80;

// Hygiene, not the guard: a copy is served with scripts off (app-serving-policy.ts),
// so nothing left in it runs. These go so the saved file is plain to read and
// stays inert if it is ever opened some other way.
const TAGS_OUT = /<\/?(?:base|link|iframe|frame|object|embed)\b[^>]*>|<meta\b[^>]*\bhttp-equiv\b[^>]*>/gi;
const TAG = /<[a-zA-Z][^<>]*>/g;
const HANDLER_ATTR = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/gi;
const SCRIPT_ADDRESS = /(\s(?:href|src|action|formaction|xlink:href|poster|data)\s*=\s*)(?:"\s*(?:javascript|vbscript):[^"]*"|'\s*(?:javascript|vbscript):[^']*'|(?:javascript|vbscript):[^\s>]*)/gi;

const attr = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unattr = (value: string) => value.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** A request's `from` as a source, or null when it names neither kind. A page
 *  is one this computer serves: plain http on a loopback host, the address the
 *  desktop's own check accepts (desktop-contract/loopback-app-url.ts). */
export function readHandCopySource(raw: unknown): HandCopySource | null {
  const f = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (typeof f.app === "string" && MOCKUP_APP_ID.test(f.app)) return { kind: "app", app: f.app };
  if (typeof f.url !== "string" || f.url.length > URL_CHARS_MAX || !isLoopbackAppUrl(f.url)) return null;
  const url = new URL(f.url);
  url.hash = "";
  return { kind: "page", url: url.href };
}

const keyOf = (source: HandCopySource) => (source.kind === "app" ? `app:${source.app}` : `page:${source.url}`);

/** The copy's own app folder. One per source, so copying a page again writes
 *  over its last copy instead of leaving another app behind. */
export function handCopyAppId(source: HandCopySource): string {
  return `by-hand-${createHash("sha256").update(keyOf(source)).digest("hex").slice(0, 12)}`;
}

/** What `html` says it is a copy of; null for a page that is not a hand copy. */
export function handCopySourceOf(html: string): HandCopySource | null {
  const value = unattr(STAMP_VALUE_RE.exec(html)?.[1] ?? "");
  if (value.startsWith("app:")) return readHandCopySource({ app: value.slice("app:".length) });
  if (value.startsWith("page:")) return readHandCopySource({ url: value.slice("page:".length) });
  return null;
}

/** `html` saying it is a copy of `source`, and nothing else about that. */
export function stampHandCopy(html: string, source: HandCopySource): string {
  const marked = markAsMockup(html.replace(STAMP_RE, ""));
  const at = MOCKUP_TAG_RE.exec(marked);
  const cut = at ? at.index + at[0].length : 0;
  return `${marked.slice(0, cut)}\n<meta name="lax-copy-of" content="${attr(keyOf(source))}">${marked.slice(cut)}`;
}

function disarmTag(tag: string): string {
  return tag.replace(HANDLER_ATTR, "").replace(SCRIPT_ADDRESS, '$1""');
}

/** The page's own title as one bounded plain line. */
function plainTitle(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/[\s\p{Cc}\p{Cf}<>&`]+/gu, " ").trim().slice(0, TITLE_CHARS_MAX) : "";
}

/** `html` titled as a copy, so the app list does not show it under the name of
 *  the app it was taken of. */
function titledAsCopy(html: string, title: unknown): string {
  const tag = `<title>Hand edits: ${plainTitle(title) || "a page"}</title>`;
  const without = html.replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, "");
  const at = /<head\b[^>]*>/i.exec(without);
  const cut = at ? at.index + at[0].length : 0;
  return `${without.slice(0, cut)}\n${tag}${without.slice(cut)}`;
}

/** What a page sent of itself, as a hand copy's file. The page is not trusted
 *  to have left its scripts out. */
export function asHandCopy(html: string, source: HandCopySource, title: unknown): string {
  const inert = cleanMockup(html).replace(TAGS_OUT, "").replace(TAG, disarmTag);
  return stampHandCopy(titledAsCopy(inert, title), source);
}

/** How the agent is told where the real thing is. */
export function handCopySourceWords(source: HandCopySource): string {
  return source.kind === "app"
    ? `the app "${source.app}" (workspace/apps/${source.app})`
    : `the page ${source.url} (this computer serves it)`;
}
