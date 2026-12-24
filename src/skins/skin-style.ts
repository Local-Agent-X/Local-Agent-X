/**
 * A skin's stylesheet: plain CSS that restyles the app window beyond colors
 * and a background (a font, stone panels, a parchment message box, picture
 * buttons). It lives in the skin's folder as `style.css`, with the pictures
 * and fonts it uses beside it, so a theme installs and shares as data: no
 * change to the app's code, on a packaged install as on a checkout.
 *
 * A theme can come from someone else (skin-share.ts), so its stylesheet is
 * checked every time it is saved, imported or served:
 *   - it reaches no network: the only url() it may hold is the bare name of a
 *     file in its own folder, and the functions and at-rules that load a URL
 *     some other way (@import, image-set(), image()) are refused;
 *   - nothing hides from that check: no backslash escape outside a string
 *     (an escape can spell url( or @import without the letters), and the
 *     braces balance, so no rule escapes the sheet;
 *   - it cannot run code: CSS has none, and the skin's own effect code runs
 *     in a sandboxed frame (skin-effect-frame.js), never here.
 * While an approval card is waiting, the window drops the stylesheet
 * (public/js/skin.js), so a theme can never restyle Approve and Deny. The
 * app's icon and name in the title bar are out of any sheet's reach at all
 * times (public/js/brand-mark.js).
 */

export const SKIN_STYLE_FILE = "style.css";
export const MAX_SKIN_STYLE_CHARS = 200_000;

/** Files a stylesheet may use: pictures and fonts. */
export const SKIN_ASSET_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".woff2", ".woff", ".ttf", ".otf"] as const;

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
/** Functions that take a URL. url() and src() are checked; the others can
 *  take a URL as a bare string, which the url check would not see. */
const URL_FUNCTIONS = new Set(["url", "src"]);
const REFUSED_FUNCTIONS = new Set(["image", "image-set", "-webkit-image-set", "element", "-moz-element", "paint", "expression"]);
const ALLOWED_AT_RULES = new Set(["font-face", "keyframes", "-webkit-keyframes", "media", "supports", "container", "property"]);

export class SkinStyleError extends Error {}

/** The line a character index is on, for an error the author can find. */
const lineOf = (css: string, i: number): number => css.slice(0, i).split("\n").length;

/** The value inside url( … ), from just after the "(": its text and where it ends. */
function urlArgument(css: string, start: number): { value: string; end: number } {
  let i = start;
  while (/\s/.test(css[i] ?? "")) i++;
  const quote = css[i] === '"' || css[i] === "'" ? css[i] : "";
  if (quote) {
    const close = css.indexOf(quote, i + 1);
    if (close < 0) throw new SkinStyleError(`An unclosed string in url() on line ${lineOf(css, start)}.`);
    const value = css.slice(i + 1, close);
    let j = close + 1;
    while (/\s/.test(css[j] ?? "")) j++;
    if (css[j] !== ")") throw new SkinStyleError(`url() on line ${lineOf(css, start)} holds more than one file name.`);
    return { value, end: j };
  }
  const close = css.indexOf(")", i);
  if (close < 0) throw new SkinStyleError(`An unclosed url( on line ${lineOf(css, start)}.`);
  return { value: css.slice(i, close).trim(), end: close };
}

/**
 * Check a stylesheet against the rules above. `files` are the names in the
 * skin's folder: every url() must name one of them. Returns the sheet as
 * given; throws a SkinStyleError that says what to change.
 */
export function checkSkinStyle(css: string, files: ReadonlySet<string>): string {
  if (css.length > MAX_SKIN_STYLE_CHARS) throw new SkinStyleError(`The stylesheet is ${css.length} characters; the limit is ${MAX_SKIN_STYLE_CHARS}.`);
  let depth = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) throw new SkinStyleError(`An unclosed comment on line ${lineOf(css, i)}.`);
      i = end + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c && css[j] !== "\n") j += css[j] === "\\" ? 2 : 1;
      if (css[j] !== c) throw new SkinStyleError(`An unclosed string on line ${lineOf(css, i)}.`);
      i = j;
      continue;
    }
    if (c === "\\") throw new SkinStyleError(`A backslash outside a string on line ${lineOf(css, i)}: write the characters themselves.`);
    if (c === "{") depth++;
    else if (c === "}" && --depth < 0) throw new SkinStyleError(`A "}" with no "{" on line ${lineOf(css, i)}.`);
    else if (c === "@") {
      const name = /^[A-Za-z-]*/.exec(css.slice(i + 1))![0].toLowerCase();
      if (!ALLOWED_AT_RULES.has(name)) {
        throw new SkinStyleError(`@${name} on line ${lineOf(css, i)} is not allowed in a theme. Allowed: ${[...ALLOWED_AT_RULES].map((r) => `@${r}`).join(", ")}.`);
      }
      i += name.length;
    } else if (c === "(") {
      const fn = /[A-Za-z0-9_-]*$/.exec(css.slice(Math.max(0, i - 40), i))![0].toLowerCase();
      if (REFUSED_FUNCTIONS.has(fn)) throw new SkinStyleError(`${fn}() on line ${lineOf(css, i)} is not allowed in a theme; use url() with a file of the theme.`);
      if (URL_FUNCTIONS.has(fn)) {
        const { value, end } = urlArgument(css, i + 1);
        if (!FILE_NAME.test(value) || value.includes("..")) {
          throw new SkinStyleError(`url(${value.slice(0, 60)}) on line ${lineOf(css, i)}: a theme uses only its own files, by bare name, like url(stone.png).`);
        }
        if (!files.has(value)) throw new SkinStyleError(`url(${value}) on line ${lineOf(css, i)}: the theme has no file of that name. Add it first.`);
        i = end;
      }
    }
  }
  if (depth !== 0) throw new SkinStyleError(`The braces do not balance: ${depth} "{" left open.`);
  return css;
}

/** Every file name a checked stylesheet uses, so a share knows what it needs. */
export function styleFiles(css: string): string[] {
  const names = new Set<string>();
  for (const m of css.matchAll(/\b(?:url|src)\(\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*\)/gi)) names.add(m[1]);
  return [...names];
}

/**
 * Parts of the window a theme's stylesheet can style, for the agent that
 * writes one (the skin tool's style_guide action). Each is held to the app's
 * markup by skin-style.test.ts, so the list cannot name something gone.
 */
export const SKIN_STYLE_HOOKS: ReadonlyArray<readonly [selector: string, what: string]> = [
  ["body", "the whole window; set font-family here for a theme font"],
  ["#sidebar", "the left sidebar: new chat, the conversation list, the nav buttons"],
  ["#chat-list", "the conversation list in the sidebar"],
  ["#chat-main", "the chat column between the sidebars; a background here moves with the panels"],
  ["#chat-toolbar", "the bar above the messages"],
  ["#messages", "the scrolling message list"],
  [".msg.user", "a message the user sent"],
  [".msg.assistant", "a reply from the agent"],
  ["#input-area", "the message box and its bar, at the bottom of the chat"],
  ["#input-box", "the message box itself"],
  ["#composer-bar", "the buttons under the message box"],
  [".input-btn", "a button in the message bar"],
  ["#agent-feeds", "the right panel (agents, files, browser, changes)"],
  ["pre, code", "code; keep it monospace so it lines up"],
];
