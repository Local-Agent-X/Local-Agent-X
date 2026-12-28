/**
 * Static tool metadata for the `browser` tool — name, description, parameters
 * schema. Split out so the dispatcher file stays focused on behavior.
 */

import { MAX_BROWSER_URL_LENGTH, MAX_NEW_TAB_URLS, resolveNewTabUrls } from "../../security/layer/browser-egress-eval.js";

export const BROWSER_TOOL_NAME = "browser";

/** How a browser call reads on the approval card: every site a new_tab opens,
 *  the page a navigate opens, the script an evaluate runs. */
export function describeBrowserCall(args: Record<string, unknown>): string {
  const a = String(args.action || "");
  if (a === "new_tab") {
    const resolved = resolveNewTabUrls(args);
    if (!resolved.error && resolved.urls.length > 1) return `Open ${resolved.urls.length} websites: ${resolved.urls.join(", ")}`;
    if (!resolved.error && resolved.urls.length === 1) return `Open website: ${resolved.urls[0]}`;
  }
  if (a === "navigate") return `Open website: ${args.url || ""}`;
  if (a === "evaluate") return `Run script in browser: ${String(args.script || "")}`;
  if (a === "upload") {
    const files = [args.path, ...(Array.isArray(args.paths) ? args.paths : [])].filter((p): p is string => typeof p === "string" && p !== "");
    if (files.length === 0) return "Upload to the open page: (no file named)";
    const names = files.map((f) => f.split(/[\\/]/).pop() || f);
    const dirs = [...new Set(files.map((f) => f.slice(0, Math.max(0, f.length - (f.split(/[\\/]/).pop() || "").length - 1))))];
    return `Upload ${names.join(", ")} into the open page${dirs.length === 1 && dirs[0] ? `, from ${dirs[0]}` : ""}`;
  }
  if (a === "emulate") {
    const device = args.device ? String(args.device) : "";
    const size = args.viewport_width && args.viewport_height ? `${args.viewport_width}x${args.viewport_height}` : "";
    return `Re-open this page in an emulated browser${device || size ? ` (${[device, size].filter(Boolean).join(" ")})` : ""} — a fresh context, so the current login is dropped`;
  }
  return `Browser: ${a}`;
}

/** What that sentence says whole (ToolDefinition.describeCallSays). A file is
 *  said by its name, without its folder, and a new tab like any other page. */
export function browserCallSays(args: Record<string, unknown>): readonly string[] {
  const a = String(args.action || "");
  if (a === "navigate") return ["url"];
  if (a === "new_tab") return [];
  return a === "evaluate" ? ["action", "script"] : ["action"];
}

export const BROWSER_TOOL_DESCRIPTION =
  "Control a REAL Chrome browser (visible window on user's desktop) to interact with web pages. " +
  "Its screenshot action captures ONLY the current WEB PAGE/TAB — shown to you INLINE in one call — never the user's physical desktop, monitor, taskbar, or other apps. " +
  "For requests like 'screenshot my screen', 'capture my desktop', or 'show my monitor', use `screen_capture` instead. " +
  "This is NOT headless — the user can see the browser window — EXCEPT while a device-emulation profile is installed, when this session's page actions run in a private context the user cannot see (see `emulate` below; every action then carries an [emulating] notice saying so). " +
  "Use this for sites that require JavaScript rendering, form filling, authentication flows, " +
  "scraping dynamic content, or any task that web_fetch/http_request cannot handle. " +
  "The browser session persists across calls — navigate once, then click/fill/extract as needed. " +
  "When a fill or click fails, take a fresh snapshot and retry with its new ref. Use evaluate only to INSPECT page state; it cannot mutate controls. " +
  "Don't just tell the user you'll retry — actually call this tool again.\n\n" +
  "WORKFLOW: navigate → snapshot → click/fill by ref. Refs are durable WITHIN the current page — [5] stays [5] across snapshots while that element is on the page. Ref ids are globally unique (a ref never means two different elements), but they only RESOLVE on the page that minted them: after a navigation to a new origin or a switch_tab, old refs are gone, so take a FRESH snapshot before using a ref. Repeat snapshots on the same page emit a DIFF (+ added / - removed / ~ changed) instead of re-listing everything, so you only need to focus on what changed.\n\n" +
  "Actions:\n" +
  "- navigate: Go to a URL (replaces current tab). ALWAYS follow with 'snapshot'.\n" +
  "- new_tab: Open a URL — or MULTIPLE urls at once via 'urls' — in additional co-drivable tabs (keeps current tab open). When the user asks to open several sites, make ONE call with all of them in 'urls'.\n" +
  "- snapshot: Observation with durable refs. First call after navigate → full list (viewport-first). Later calls → diff since last observation. Pass full:true to force a complete re-list of EVERY current element and ref — use it when you no longer have the earlier full list (it scrolled out of your context) instead of guessing refs. Use 'observe' for structured buckets.\n" +
  "- click: Click by ref number (set 'ref') or CSS selector (set 'selector'). Ref is more reliable.\n" +
  "- click_text: Click element by visible text (set 'text'). Good for popups/modals.\n" +
  "- fill: Fill input by ref (set 'ref' + 'value') or CSS selector (set 'selector' + 'value').\n" +
  "- select: Choose dropdown option by ref (set 'ref' + 'value') or CSS selector (set 'selector' + 'value').\n" +
  "- upload: Hand a LOCAL FILE to the page's file chooser (set 'ref' + 'path'; several files: 'paths'). The ref is the file input itself or the button/drop zone that opens the picker — no OS dialog opens, the file lands in the input as if the user had picked it. The file must be one you may read; a credential or secret file of the user's own (a key, .env, service-account JSON) is put to the user as an approval card first and refused when nobody is watching; LAX's own data files are never uploaded. Never 'fill' a file input with a path.\n" +
  "- extract: Get visible text from the page or a specific element. On a large page, pass 'find' to get only the matching lines instead of the whole page.\n" +
  "- screenshot: Capture the current page — the image is returned INLINE, so you SEE the page in this one call (no view_image or screen_capture needed). A full-resolution PNG is also saved; use its path with view_image to re-view later or send_image to share it.\n" +
  "- images: List the page's pictures (its preview image first), each with alt text and the link it sits in — the addresses to put on a show_card.\n" +
  "- evaluate: Run read-only JavaScript to inspect the page. It cannot click, type, focus, remove overlays, or mutate DOM/form state; use click/fill/select with fresh refs for actions. The browser itself stops a script at any step that could change something, and at a few plain reads: use querySelector, not getElementById, matches or closest; no fetch, async or promises.\n" +
  "- act: Natural language action — 'click the login button', 'fill email with test@test.com'. Figures out the right element from a snapshot automatically.\n" +
  "- observe: Summarize what's actionable on the page — buttons, links, inputs, dropdowns with their ref numbers. Form controls also show live state as {checked}/{unchecked}/{filled}/{disabled}, so re-observe after a click to confirm a checkbox toggled instead of reading the DOM by hand.\n" +
  "- emulate: Render as a DIFFERENT DEVICE for the rest of the session — viewport size, deviceScaleFactor, isMobile/hasTouch, and USER AGENT. Pass device='iphone'|'android'|'ipad' (or 'desktop' to clear), or viewport_width + viewport_height (plus optional user_agent / is_mobile / has_touch / device_scale_factor). USE THIS BEFORE INVESTIGATING ANY MOBILE-ONLY BUG: many sites serve phones a DIFFERENT HTML document keyed on the user agent, so a desktop rendering can look perfectly clean while the reported defect is right there on mobile. Then use screenshot/snapshot to see the page as that device does. Emulation opens a FRESH isolated context (the current URL is re-opened; cookies/logins do NOT carry over). On the in-app browser that context is PRIVATE (headless unless an earlier external-Chrome fallback had already started this session's Chrome visible) and the user's own window is left untouched — but this session's page actions (navigate/snapshot/screenshot/extract/evaluate/layout_report/click/fill/tabs, and the secret fill/capture tools) then run against the emulated context until you call emulate device='desktop' to go back, and read_console/read_network/read_response are unavailable while emulating. TWO CONSEQUENCES THAT MISLEAD IF YOU DO NOT KNOW THEM: (1) the emulated context has NO cookies and NO logins, so a login-gated page renders LOGGED OUT there — a mobile-vs-desktop comparison on an authenticated page is then comparing a logged-out mobile document against a logged-in desktop one, which is a different page and not a mobile layout defect; (2) while emulating, 'tabs' lists only the emulated context's own tabs — the [user tab] rows disappear and 'switch_tab' can no longer reach the tabs the user has open, so the usual escape hatch for a login-gated page (the user is already signed in there) is unavailable until emulation is cleared. After emulating, layout_report is the call that shows WHICH element produces the mobile layout.\n" +
  "- layout_report: REACH FOR THIS FIRST whenever the question is about how a page LOOKS — 'why does this page look wrong', 'what is that grey strip/bar', 'what is causing the horizontal scroll', 'which @media rule is matching at this width', 'does our page match the original' — instead of hand-rolling probes with evaluate or writing a scratch script. ONE read-only call that returns RAW layout data for the CURRENT page as JSON — do not hand-roll this with evaluate and do not write a scratch HTML file to test it. The JSON holds: document overflow (scrollWidth vs clientWidth), scanned elements whose rect extends past the viewport with a selector and rect (worst 20 listed; overflowingElementsTotal counts the scanned ones), which @media conditions currently match (matchingMediaQueriesTotal counts distinct full conditions; the listed text may be cut), the computed html/body/canvas background colours, and the geometry of scanned position:fixed / position:sticky elements. Rules: an element whose OWN computed display is none or visibility is hidden is not measured (hiddenElementsSkipped — head elements such as script/style/meta/link/title count here); an element whose rect has 0 width or 0 height is not measured (zeroSizeElementsSkipped — this is where the descendants of a display:none ancestor land, since their own computed display is not none); any positive rounded overflow past the right OR left viewport edge is listed. Stylesheets that are disabled, or whose own media condition (link media=, @import ... media) does not currently match, are not walked (disabledSheetsSkipped, sheetsSkippedByMedia). Page strings are cut to fixed sizes: url and userAgent (urlTruncated, userAgentTruncated), labels, media text, and selectors — a row with selectorTruncated: true holds a cut selector that is NOT usable for querySelector; use its rect and text instead. A page value that is not a finite number is reported as null and named in nonNumericFields (that name list is capped — nonNumericFieldsTruncated says more were dropped). The document is JSON under a size budget: when list rows had to be dropped to fit it sets listsTrimmedForSize and the *Listed counts say how many remain, when even the scalars did not fit you get {reportTooLarge, bytesBeforeFallback, url, knownGaps}, when a page global threw you get {reportFailed, error, knownGaps}, and a page that swapped out a JS builtin before the probe started can still produce output truncated to '[Truncated at 8000 chars]' rather than JSON. The untrusted-content wrapper may substitute [REDACTED_SECRET] for a registered secret value inside a string; apart from that it leaves the document's shape and counts as the page produced them. It states NO verdict; read the completeness flags yourself: cssWalkIncomplete, elementScanIncomplete, scanTruncated, listsTrimmedForSize, unreadableStyleSheets and the rest — wherever one is set, the counts it covers are LOWER BOUNDS, and a zero there is not evidence of absence. knownGaps lists what the probe does not see (@container queries, closed shadow roots, the inside of open shadow roots and iframes). Pair with emulate to measure the mobile rendering.\n" +
  "- scroll: Scroll the page. value='up'|'down'|'top'|'bottom' OR ref=N to scroll that element into view.\n" +
  "- press: Press a key on the page as a person would (trusted keydown/keyup with its real code): set 'key' to one character ('w', '1'), a named key (Enter, Escape, Tab, Space, Backspace, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, F1-F12), or a chord ('Control+a', 'Shift+Tab'). 'hold_ms' keeps it down that long (default 100, max 5000): a game reading held keys, or 'walk forward for a second'. The key goes to whatever has focus; click a field first to type into it, and use 'fill' for whole values. Never types into a password field.\n" +
  "- tabs: List all open tabs with URLs and titles — including the user's own browser tabs, marked [user tab].\n" +
  "- switch_tab: Switch to a tab by index (set 'value' to tab number). Switching onto a [user tab] row TAKES CONTROL of the user's own tab — use it when the user says they're already logged in, or asks you to act on the page they have open. Indexes are as-of the LAST 'tabs' listing; taking over a user tab requires a current listing, and if the tabs changed in between the switch refuses — run 'tabs' again.\n" +
  "- close_tab: Close ONE tab by index (set 'value' to tab number from 'tabs') — done with a tab you opened, close it instead of ending the whole session. Refuses user tabs and the first/only tab (use 'close' for the whole session). Indexes SHIFT after a close; the result includes the fresh listing.\n" +
  "- info: Get current page URL, title, and engine.\n" +
  "- read_console: Read the page's recent console output (errors/warnings/logs, newest last). Check this after acting — especially when verifying an app you're building — instead of guessing why a page is broken. Reads the in-app browser's console; on the external-Chrome fallback it's unavailable.\n" +
  "- read_network: Read recent network request outcomes (HTTP status or failure per request, plus in-flight count). Use it to spot failed API calls / 4xx-5xx responses after acting, especially when verifying an app you're building. When a page's data comes from a JSON/XHR/RSS endpoint, read_network surfaces it under 'API/data endpoints observed' (GET, 2xx, path-only — query strings are stripped); prefer replaying a complete URL with http_request for clean structured data over scraping, but add back any needed query params and verify the response since a param-driven endpoint won't replay as-is. Reads the in-app browser's network; unavailable on the external-Chrome fallback.\n" +
  "- read_response: Fetch the actual JSON/text BODY a data endpoint returned (not just its status). After read_network surfaces an 'API/data endpoints observed' URL, use read_response with that full 'url' to read the structured payload directly instead of scraping the rendered page. When the body is no longer buffered it is RE-FETCHED with the page's session (labelled as such; a one-shot or param-driven endpoint may answer differently), and that re-fetch is subject to the same web-access policy as navigate — a refused URL returns the policy's reason instead of a body. JSON/text/XML/RSS only (binary/media refused); the body is size-capped and treated as untrusted external content. In-app browser only; unavailable on the external-Chrome fallback and blocked on sensitive/secret-bearing pages.\n" +
  "- downloads: List released, quarantined, rejected, and failed browser downloads for this session.\n" +
  "- release_download: Release a quarantined archive or macro-enabled document after user approval (set 'download_id').\n" +
  "- dialog_accept: Accept a pending dialog. The in-app browser only intercepts beforeunload prompts — alert/confirm/prompt render natively to the co-driving user to handle (the external-Chrome fallback does capture all three). Pass 'value' for a prompt() response on that fallback.\n" +
  "- dialog_dismiss: Dismiss a pending dialog (same caveat: in-app, only beforeunload is interceptable; native alert/confirm/prompt popups belong to the user).\n" +
  "- history: Search shared browser history (pass 'find' to filter, 'limit' to cap rows; newest first). It covers the user's own browsing too — when they mention 'that site from yesterday' or a page they had open, check history FIRST instead of web-searching for it.\n" +
  "- bookmark_add: Save a bookmark. With no 'url'/'title' it bookmarks the CURRENT page. Bookmarks are shared with the user — when they say 'post it to the usual place' or 'save it where I keep those', this is that place.\n" +
  "- bookmarks: List shared bookmarks (pass 'find' to filter). Shared both ways: check here first when the user refers to a saved/usual site.\n" +
  "- close: Close the browser session.\n\n" +
  "TIPS:\n" +
  "- After navigate, ALWAYS take a snapshot before interacting.\n" +
  "- Use click_text for popups/modals where you can see the button text.\n" +
  "- When a login opens a new tab, use 'tabs' then 'switch_tab'.\n" +
  "- When the user says they're logged in on a page, use 'tabs' to find their tab and 'switch_tab' to take it over instead of logging in again.\n\n" +
  "OBSTRUCTIONS (overlays, consent/cookie banners, modals): a snapshot may report " +
  "'OBSTRUCTION DETECTED' with no accept/dismiss button. Do NOT hand the task back to " +
  "the user over this — clear it yourself, in order:\n" +
  "1. click_text on a visible 'Accept'/'Got it'/'Close'/'X' label if there is one.\n" +
  "2. Take a fresh full snapshot; the obstruction may be the active dialog itself, and its controls need current refs.\n" +
  "3. If it sits over the control you want, use click_text or a current ref. Do not remove page DOM with evaluate.\n" +
  "Only ask the user to act when the blocker is something ONLY they can supply " +
  "(a password, a 2FA code, a CAPTCHA) — and only after you've actually tried the above. " +
  "While the browser is open and responding, keep driving; don't stop with a summary.";

/** Tier-compact text (see ToolDefinition.compactDescription). */
export const BROWSER_TOOL_COMPACT_DESCRIPTION =
  "Control a real Chrome window (screenshot = the page only; desktop needs screen_capture). " +
  "Workflow: navigate → snapshot → click/fill by ref; re-snapshot after navigating or a failed action. Clear overlays via click_text.";

export const BROWSER_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["navigate", "new_tab", "snapshot", "click", "click_text", "fill", "select", "upload", "extract", "screenshot", "evaluate", "act", "observe", "emulate", "layout_report", "images", "scroll", "press", "tabs", "switch_tab", "close_tab", "info", "read_console", "read_network", "read_response", "downloads", "release_download", "dialog_accept", "dialog_dismiss", "history", "bookmark_add", "bookmarks", "close"],
      description: "The browser action to perform. Use 'snapshot' to see interactive elements with ref numbers, then 'click' with a ref. Use 'new_tab' to open a URL in a new tab without closing the current one.",
    },
    url: {
      type: "string",
      maxLength: MAX_BROWSER_URL_LENGTH,
      description: "URL to navigate to (required for 'navigate'; also the endpoint URL for 'read_response')",
    },
    urls: {
      type: "array",
      maxItems: MAX_NEW_TAB_URLS,
      items: { type: "string", maxLength: MAX_BROWSER_URL_LENGTH },
      description:
        "Multiple URLs for 'new_tab' — ONE call opens one tab per URL. " +
        "Prefer this over repeated new_tab calls when the user asks for several sites. " +
        "Takes precedence over 'url' when both are set.",
    },
    engine: {
      type: "string",
      enum: ["chromium", "firefox", "webkit"],
      description:
        "Browser engine to use (optional, default: chromium). " +
        "chromium = Chrome/Edge, firefox = Firefox, webkit = Safari. " +
        "Switching engine closes the current session and opens a new one.",
    },
    ref: {
      type: "number",
      description: "Ref number from snapshot (preferred for click/fill/select — more reliable than CSS selectors)",
    },
    selector: {
      type: "string",
      description: "CSS selector (fallback — use ref from snapshot instead when possible)",
    },
    text: {
      type: "string",
      description: "Visible text to click (for 'click_text' action — clicks element containing this text)",
    },
    value: {
      type: "string",
      description: "Text to type, option to select, or tab index number for 'switch_tab'/'close_tab'",
    },
    script: {
      type: "string",
      description: "JavaScript code to evaluate in the page (required for 'evaluate')",
    },
    key: {
      type: "string",
      description: "For 'press': one character, a named key (Enter, Escape, Space, ArrowUp, F5), or a chord ('Control+a').",
    },
    hold_ms: {
      type: "number",
      description: "For 'press': how long the key stays down, in ms (default 100, max 5000).",
    },
    path: {
      type: "string",
      description: "For 'upload': the local file to hand to the page's file chooser (absolute, or relative to the project).",
    },
    paths: {
      type: "array",
      items: { type: "string" },
      description: "For 'upload': several local files at once, for a multi-file input. Takes precedence over 'path' when both are set.",
    },
    full: {
      type: "boolean",
      description:
        "For 'snapshot': force a complete re-list of ALL current elements with their refs instead of a diff. " +
        "Use when the earlier full list is no longer in your context.",
    },
    find: {
      type: "string",
      description: "For 'extract': return only page lines matching this text (case-insensitive) plus context, instead of the whole page. Prefer this when you know what you're looking for on a large page. For 'history'/'bookmarks': substring filter on url/title.",
    },
    limit: {
      type: "number",
      description: "For 'history': maximum entries to return (default 25, max 100).",
    },
    device: {
      type: "string",
      enum: ["iphone", "android", "ipad", "desktop"],
      description: "For 'emulate': a device preset supplying viewport, deviceScaleFactor, touch flags AND a real mobile user agent. 'desktop' clears emulation.",
    },
    viewport_width: {
      type: "number",
      description: "For 'emulate': viewport width in CSS pixels (required with viewport_height when no 'device' preset is given).",
    },
    viewport_height: {
      type: "number",
      description: "For 'emulate': viewport height in CSS pixels.",
    },
    device_scale_factor: {
      type: "number",
      description: "For 'emulate': devicePixelRatio (e.g. 3 for a modern phone). Default 1.",
    },
    is_mobile: {
      type: "boolean",
      description: "For 'emulate': set the mobile meta-viewport behaviour (Chromium only).",
    },
    has_touch: {
      type: "boolean",
      description: "For 'emulate': advertise touch support to the page.",
    },
    user_agent: {
      type: "string",
      description: "For 'emulate': override the user agent. Sites that serve phones a different document key on THIS — a mobile viewport alone is not enough.",
    },
    download_id: {
      type: "string",
      description: "Quarantined download ID from the 'downloads' action (required for 'release_download').",
    },
  },
  required: ["action"],
};
