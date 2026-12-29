/**
 * What a built app is, in one line, for whoever has to recognise it: the
 * project catalog in the prompt and the past-chat search. Its folder name is a
 * slug picked before the app was ("blurry-vision" is titled "Through Her Eyes").
 *
 * The line is the page's own title and what its build stored
 * (app-build-brief.ts). An app with nothing stored is described by its own
 * files: the page's meta description, its spec's summary, its README. AGENTS.md
 * is not one of them: the harness writes it, with the same heading for every app.
 *
 * Read on many turns, so an app is read again only when one of those files
 * changes, and each file only as far as HEAD_BYTES.
 */
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { decodeHtmlEntities } from "../app-renderer/sanitize.js";
import { contentWords, nameWords } from "../memory/text-utils.js";
import { detectInjection, normalizeHomoglyphs, redactKnownSecrets, stripControlChars, stripSystemInjectionTags } from "../sanitize.js";
import { isMockupPage } from "./mockup-document.js";
import { APP_BRIEF_FILE, descriptionLine, storedAppDescription } from "./app-build-brief.js";

const HEAD_BYTES = 8192;
const PAGE_FILE = "index.html";
const SPEC_FILE = join("spec", "product.md");
const README_FILE = "README.md";
const MAX_CACHED_APPS = 1000;

/** What create_page puts after a page's title: ours, not the page's. */
export const PAGE_TITLE_SUFFIX = " — Local Agent X";

const cache = new Map<string, { stamp: string; text: string }>();

/** A file's first HEAD_BYTES, or "" when it is missing or not a plain file (a
 *  link could name a file outside the app). */
function readHead(path: string): string {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return "";
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    return buffer.toString("utf-8", 0, readSync(fd, buffer, 0, HEAD_BYTES, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function titleIn(html: string): string {
  // The title is HTML text: "Baddies &amp; Sugar Daddies" reached the phone's app
  // list with the entity spelled out (2026-12-14).
  const raw = html.match(/<title[^>]*>([^<]{1,120})<\/title>/i)?.[1] ?? "";
  return decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
}

/** The page's own <title>, from the head of its index.html, or "" when it has none.
 *  An app the agent builds names itself there ("Through Her Eyes"); its folder is a
 *  slug picked before the name was ("blurry-vision"). */
export function pageTitle(indexPath: string): string {
  return titleIn(readHead(indexPath));
}

/** Whether the page at `indexPath` is a mockup (mockup-document.ts), from its head. */
export function pageIsMockup(indexPath: string): boolean {
  return isMockupPage(readHead(indexPath));
}

function metaDescriptionIn(html: string): string {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\bname\s*=\s*["']?description\b/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    return decodeHtmlEntities(content?.[1] ?? content?.[2] ?? "");
  }
  return "";
}

/** A markdown text's first paragraph of prose: no heading, list, quote, table, code or markup. */
function firstParagraph(markdown: string): string {
  const lines: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const prose = line.trim() !== "" && !/^\s*(?:#|[-*+]\s|>|\||```|<|!\[|---)/.test(line);
    if (prose) lines.push(line);
    else if (lines.length > 0) break;
  }
  return lines.join(" ");
}

/** What a Product Build's spec says the app is: the summary that opens
 *  spec/product.md. "" when the project has none. */
export function specSummary(projectDir: string): string {
  return firstParagraph(readHead(join(projectDir, SPEC_FILE)));
}

function derivedDescription(appDir: string, page: string, saysMore: (text: string) => boolean): string {
  const readme = readHead(join(appDir, README_FILE));
  const facts = [metaDescriptionIn(page), specSummary(appDir), /^#\s+(.+)$/m.exec(readme)?.[1] ?? "", firstParagraph(readme)];
  return descriptionLine(facts.find(saysMore) ?? "");
}

function readDescription(appDir: string, appName: string): string {
  const page = readHead(join(appDir, PAGE_FILE));
  const beyond = (known: string[]) => (text: string) => contentWords(text).some((w) => !known.includes(w));
  const name = nameWords(appName);
  const about = storedAppDescription(appDir) || derivedDescription(appDir, page, beyond(name));
  const fullTitle = titleIn(page);
  const title = fullTitle.endsWith(PAGE_TITLE_SUFFIX) ? fullTitle.slice(0, -PAGE_TITLE_SUFFIX.length) : fullTitle;
  return [beyond([...name, ...contentWords(about)])(title) ? title : "", about].filter(Boolean).join(": ");
}

/** The files a description is read from, as they stand: name, time, size. */
function sourcesStamp(appDir: string): string {
  return [APP_BRIEF_FILE, PAGE_FILE, SPEC_FILE, README_FILE].map((file) => {
    const st = lstatSync(join(appDir, file), { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : "-";
  }).join("|");
}

/** A page's or a build's words made fit to quote in the prompt: one line, no
 *  tags or quotes that could close what holds them, no known secret. Text that
 *  reads as an instruction to the agent is left out whole. */
function quotable(text: string): string {
  const clean = normalizeHomoglyphs(stripControlChars(redactKnownSecrets(text)));
  if (detectInjection(clean).length > 0) return "";
  return stripSystemInjectionTags(clean).replace(/[<>]/g, " ").replace(/"/g, "'").replace(/\s+/g, " ").trim();
}

/** What the app in `appDir` is, in one line safe to quote in the prompt; ""
 *  when nothing says more than its folder name does. */
export function describeApp(appDir: string, appName: string): string {
  let stamp: string;
  try { stamp = sourcesStamp(appDir); } catch { return ""; /* unreadable folder */ }
  let known = cache.get(appDir);
  if (known?.stamp !== stamp) {
    known = { stamp, text: readDescription(appDir, appName) };
    if (cache.size >= MAX_CACHED_APPS) cache.clear();
    cache.set(appDir, known);
  }
  return quotable(known.text);
}
