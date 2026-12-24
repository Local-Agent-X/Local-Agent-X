/**
 * The layout diagnostic script — one read-only page probe that returns RAW DATA about the current page as a
 * compact JSON string: document overflow, elements whose rect extends past the viewport, currently matching
 * @media conditions, html/body/canvas background colours, fixed/sticky geometry, and per-count flags. It states
 * no verdict and its consumer adds none (see the revert 55cea840 for why). Where a flag is set, the count it
 * covers is a floor. The page owns each global the script reads (navigator.userAgent, innerWidth,
 * getComputedStyle, clientWidth, ...) AND each builtin it runs on, so the script is written around per-field
 * rules and stated limits rather than per-field trust.
 *
 * OUTPUT — one JSON document. When it fits LAYOUT_REPORT_MAX_CHARS it is returned whole; when list rows had to
 * be dropped to fit, `listsTrimmedForSize` is set and the `*Listed` counts say how many remain; when the
 * scalars by themselves do not fit, a small {reportTooLarge, bytesBeforeFallback, url, knownGaps} document is
 * returned; when the probe throws, {reportFailed, error, knownGaps}. Serialization runs on the builtins
 * captured by the script's first statement (the `B` bag) and reaches for no JSON.stringify at runtime. LIMIT: a
 * page that replaced a builtin BEFORE that first statement can still drive output the evaluate layer truncates
 * at MAX_TEXT_LENGTH (8,000, launcher.ts), in which case the model sees `[Truncated at 8000 chars]` in place of
 * JSON. Tests: "300 hostile pages through the real evaluateScript at the shipped budget", "a page that replaces
 * JSON.stringify and Array.prototype.map before the script's first statement still yields a parseable report
 * under the budget".
 *
 * WRAPPER — the untrusted-content wrapper (sanitize.ts wrapExternalContent) may substitute `[REDACTED_SECRET]`
 * for a registered secret value inside a string value (step 0, redactKnownSecrets). Past that substitution its
 * tag-stripping, marker-neutralizing and homoglyph normalization find nothing to edit, because inside string
 * values `<`, `>`, `[` and each code point from U+007F up are serialized as \uXXXX. Tests: "a page carrying the
 * wrapper's trigger strings in ids, classes, labels and media text round-trips byte-for-byte through the
 * handler", "for every UTF-16 code unit, the script's one-char literal is a fixed point of the wrapper's edit
 * steps", "the script's serializer agrees with JSON.stringify + LAYOUT_REPORT_JSON_ESCAPE over the whole UTF-16
 * range", "a page echoing a registered secret: the wrapped bytes differ from the raw bytes by [REDACTED_SECRET]
 * substitutions and nothing else". Per-field rules, each naming the test that pins it, live on the constants
 * below and in the header of layout-report-css.ts.
 */
import { LAYOUT_REPORT_CSS_WALK } from "./layout-report-css.js";
import { LAYOUT_REPORT_ELEMENT_ROW, LAYOUT_REPORT_ELEMENT_SCAN } from "./layout-report-elements.js";
import { LAYOUT_REPORT_PAGE_VALUES } from "./layout-report-page-values.js";

/** Max elements listed per section, and max nodes walked. */
export const LAYOUT_REPORT_LIST_CAP = 20, LAYOUT_REPORT_SCAN_CAP = 4000;
/** Max CSS rules visited across the walked sheets while recursing into grouping rules (@layer / @supports /
 *  nested @media), and how deep that recursion may go. */
export const LAYOUT_REPORT_RULE_CAP = 20000, LAYOUT_REPORT_RULE_DEPTH = 12;
/** Per-element label budget: nodes visited and characters collected BEFORE the cut to LAYOUT_REPORT_LABEL_CHARS.
 *  Bounds the work, not just the result. The `out.length >= LABEL_COLLECT` check runs BEFORE the append, so the
 *  last text node lands whole: the collected buffer is bounded by LABEL_COLLECT plus one text node, and is then
 *  cut to LAYOUT_REPORT_LABEL_CHARS. Test: "a row's label is the element's text cut to the label cap". */
export const LAYOUT_REPORT_LABEL_NODES = 40, LAYOUT_REPORT_LABEL_COLLECT = 200;
/** Size budget for the compact JSON the script returns. page-ops.evaluateScript hard-truncates evaluate output
 *  at MAX_TEXT_LENGTH (8,000, launcher.ts) and a truncated document is not JSON. Test: "compact JSON, flags
 *  before lists, under the evaluate cap at 200 rows through the real evaluateScript". */
export const LAYOUT_REPORT_MAX_CHARS = 7_800;
/** Caps on page-supplied strings, in SERIALIZED chars (the length of the string's JSON literal, quotes and
 *  escapes included — a backslash costs 2, a control char or a non-ASCII char 6). Tests: "url ... at exactly the
 *  cap and one over", "userAgent ... at exactly the cap and one over", "a selector built from a huge id is cut
 *  ... and marked", "a media condition longer than LAYOUT_REPORT_MEDIA_CHARS is evaluated whole and listed cut",
 *  "a row's label is the element's text cut to the label cap". */
export const LAYOUT_REPORT_URL_MAX = 2_048;
export const LAYOUT_REPORT_USER_AGENT_MAX = 512;
export const LAYOUT_REPORT_SELECTOR_CHARS = 120;
export const LAYOUT_REPORT_MEDIA_CHARS = 200;
export const LAYOUT_REPORT_LABEL_CHARS = 62;
/** Computed keywords and colours (position, zIndex, backgroundColor) — page strings too, since the page can
 *  replace getComputedStyle. */
export const LAYOUT_REPORT_VALUE_CHARS = 80;
/** The url in the reportTooLarge fallback document. */
export const LAYOUT_REPORT_FALLBACK_URL_CHARS = 256;
/** How many names nonNumericFields carries before it stops growing and sets nonNumericFieldsTruncated. The
 *  scalar reads run BEFORE the element loop so the budget is spent on them first and per-row rect names take
 *  what is left. Sized off the TRIM FLOOR — the document with all three lists emptied, every page string at its
 *  cap, every cssWalkIncomplete/elementScanIncomplete note firing and this list full: 7,506 serialized chars at
 *  30 names (294 under LAYOUT_REPORT_MAX_CHARS), against 7,986 at 40, which would have made the fallback
 *  document the only reachable output for such a page. That floor is a hand measurement against this key set,
 *  not a test. Test: "a page whose getBoundingClientRect returns NaN names the rect fields per row and stops the
 *  list at its cap". */
export const LAYOUT_REPORT_NON_NUMERIC_CAP = 30;
/** Escaped as \uXXXX inside serialized string values: the angle brackets and the `[` of the wrapper's own
 *  markers, and everything from U+007F up (its control, invisible and homoglyph classes are all there). The
 *  script's own serializer does not read this regex — it escapes by code-unit range — and the two are pinned
 *  together by "the script's serializer agrees with JSON.stringify + LAYOUT_REPORT_JSON_ESCAPE over the whole
 *  UTF-16 range". */
export const LAYOUT_REPORT_JSON_ESCAPE = /[<>\[\u007f-\uffff]/g;

/** Stated on the report unconditionally. These are limits of the probe, not findings about the page, and none
 *  of them has a runtime detector. */
export const LAYOUT_REPORT_KNOWN_GAPS: readonly string[] = Object.freeze([
  "@container queries are not detected: there is no matchMedia equivalent, so matchingMediaQueries covers @media only. A page whose responsiveness is container-query driven can show zero matching queries here.",
  "Closed shadow roots are not detectable, so nothing inside one is counted, measured or walked, and openShadowRoots does not include them.",
  "Elements inside open shadow roots and inside iframe documents are not measured: they are counted (openShadowRoots / iframes) but do not appear in overflowingElements or fixedAndStickyElements.",
  "Stylesheets inside iframe documents are not walked; only the document's own sheets, its adoptedStyleSheets and the sheets of the open shadow roots that were visited are.",
]);

/** Script statements: the reasons each count is incomplete, from the CSS walk's
 *  and the element scan's counters. Declares cssNotes, elementNotes, joinNotes. */
const INCOMPLETE_NOTES = `  // ONE reason field per count, naming each reason it is incomplete. Two
  // booleans a reader has to remember to OR together is how a cap once went
  // unreported: the reader forgot to include it.
  const cssNotes = [], elementNotes = [];
  const note = (list, text) => B.push.call(list, text);
  if (css.unreadableSheets > 0) note(cssNotes, css.unreadableSheets + " stylesheet(s) could not be read (cross-origin CSS, e.g. served from a CDN, or a sheet whose rules were unavailable)");
  if (css.unreadableRules > 0) note(cssNotes, css.unreadableRules + " rule(s) could not be read or had unreadable children");
  if (css.unloadedImports > 0) note(cssNotes, css.unloadedImports + " @import rule(s) had no loaded stylesheet (blocked, still loading, or failed), so their rules were not walked");
  if (css.unevaluableConditions > 0) note(cssNotes, css.unevaluableConditions + " media condition(s) could not be evaluated by matchMedia");
  if (css.ruleCapTruncations > 0) note(cssNotes, "the CSS rule walk hit its cap of ${LAYOUT_REPORT_RULE_CAP} rules, so rules after that point were skipped");
  if (css.depthTruncations > 0) note(cssNotes, "the CSS rule walk hit its nesting-depth cap of ${LAYOUT_REPORT_RULE_DEPTH} at " + css.depthTruncations + " point(s) (deeply nested @layer/@supports/@media, native CSS nesting, or a long @import chain), so the rules below those points were skipped");
  if (shadowRootCount > shadowRootsSeen.length) note(cssNotes, "only " + shadowRootsSeen.length + " of " + shadowRootCount + " open shadow root(s) had their stylesheets walked");
  // Sheet discovery for shadow roots and iframes happens INSIDE the element
  // loop over nodes[0..SCAN), so a capped element scan is ALSO a capped CSS
  // walk: a shadow root past node SCAN was not visited and its sheets not read.
  if (scanCapped) note(cssNotes, "element scan capped before all shadow roots/iframes could be visited: any open shadow root or iframe after node " + SCAN + " was never seen and its stylesheets were not walked");
  if (iframeCount > 0) note(cssNotes, iframeCount + " iframe(s) are on the page and their stylesheets were NOT walked");
  if (scanCapped) note(elementNotes, "the element scan stopped after " + nodes.length + " nodes (its cap), so nothing later in the document was measured");
  if (shadowRootCount > 0) note(elementNotes, shadowRootCount + " open shadow root(s) were found and the elements inside them were NOT measured (the walk does not pierce shadow DOM)");
  if (iframeCount > 0) note(elementNotes, iframeCount + " iframe(s) (" + sameOriginIframeCount + " same-origin) were found and their documents were NOT measured");
  const joinNotes = (list) => {
    let out = "";
    for (let i = 0; i < list.length; i++) out += (i ? "; " : "") + list[i];
    return list.length ? out : null;
  };`;

/** Script statements: serializes `report` within MAX_CHARS, dropping list rows
 *  and then falling back to the reportTooLarge document. Declares json. */
const FIT_TO_SIZE = `  // COUNTED: rows dropped here show as listsTrimmedForSize plus the *Listed
  // counts falling below min(total, listCap). The totals are untouched. Each
  // pass pops the tail of whichever list is currently LONGEST; on a tie the
  // earlier entry here goes first (test: "the trim tie-break is media, then
  // fixed, then overflowing").
  const tiePriority = ["matchingMediaQueries", "fixedAndStickyElements", "overflowingElements"];
  const listedKey = { overflowingElements: "overflowingElementsListed", fixedAndStickyElements: "fixedAndStickyListed", matchingMediaQueries: "matchingMediaQueriesListed" };
  let json = toJson(report);
  while (json.length > MAX_CHARS) {
    let key = null;
    for (let i = 0; i < tiePriority.length; i++) {
      const k = tiePriority[i];
      if (report[k].length > 0 && (key === null || report[k].length > report[key].length)) key = k;
    }
    if (key === null) break;
    B.pop.call(report[key]);
    report[listedKey[key]] = report[key].length;
    report.listsTrimmedForSize = true;
    json = toJson(report);
  }
  // Last guard: with the lists empty and the document still over the cap,
  // return the fallback document in its place.
  if (json.length > MAX_CHARS) json = toJson({ reportTooLarge: true, bytesBeforeFallback: json.length, url: str(href.value, FALLBACK_URL_CHARS).value, knownGaps: KNOWN_GAPS });`;

/** The script, with the size budget as a parameter so a test can lower it
 *  far enough to reach the fallback document (at the shipped budget the
 *  capped scalars sum to less than it). */
export function buildLayoutReportScript(maxChars = LAYOUT_REPORT_MAX_CHARS): string {
  return `(() => {
  // FIRST STATEMENT: the builtins this script and the CSS walk run on, read before any page code the probe
  // triggers gets a turn. Prototype methods go through B.<name>.call(obj, ...), so an own-property the page put
  // on the object is out of the path; map/filter/join/indexOf are gone, replaced by index loops. LIMIT: a page
  // that replaced one of these BEFORE this line owns it here too (header).
  const B = {
    String: String, Number: Number, isFinite: Number.isFinite, round: Math.round, min: Math.min, max: Math.max,
    isArray: Array.isArray, keys: Object.keys, Map: Map, Set: Set,
    slice: Array.prototype.slice, push: Array.prototype.push, pop: Array.prototype.pop, sort: Array.prototype.sort,
    sslice: String.prototype.slice, strim: String.prototype.trim, ssplit: String.prototype.split,
    slower: String.prototype.toLowerCase, charCodeAt: String.prototype.charCodeAt, sreplace: String.prototype.replace,
    mapHas: Map.prototype.has, mapGet: Map.prototype.get, mapSet: Map.prototype.set, setHas: Set.prototype.has, setAdd: Set.prototype.add,
  };
  const CAP = ${LAYOUT_REPORT_LIST_CAP}, SCAN = ${LAYOUT_REPORT_SCAN_CAP}, MAX_CHARS = ${maxChars};
  const LABEL_NODES = ${LAYOUT_REPORT_LABEL_NODES}, LABEL_COLLECT = ${LAYOUT_REPORT_LABEL_COLLECT}, LABEL_CHARS = ${LAYOUT_REPORT_LABEL_CHARS};
  const URL_MAX = ${LAYOUT_REPORT_URL_MAX}, UA_MAX = ${LAYOUT_REPORT_USER_AGENT_MAX}, SELECTOR_CHARS = ${LAYOUT_REPORT_SELECTOR_CHARS};
  const VALUE_CHARS = ${LAYOUT_REPORT_VALUE_CHARS}, FALLBACK_URL_CHARS = ${LAYOUT_REPORT_FALLBACK_URL_CHARS}, NON_NUMERIC_CAP = ${LAYOUT_REPORT_NON_NUMERIC_CAP};
  const KNOWN_GAPS = ${JSON.stringify(LAYOUT_REPORT_KNOWN_GAPS)};
${LAYOUT_REPORT_PAGE_VALUES}
  const failed = (e) => {
    let message = "";
    try { message = B.String(e && e.message ? e.message : e); } catch (x) { message = ""; }
    return toJson({ reportFailed: true, error: str(message, FALLBACK_URL_CHARS).value, knownGaps: KNOWN_GAPS });
  };
  try {
  const de = document.documentElement, body = document.body, vw = B.Number(de.clientWidth);
${LAYOUT_REPORT_ELEMENT_ROW}
  // The scalar reads run BEFORE the element loop so the NON_NUMERIC_CAP budget
  // is spent naming them first; per-row rect names take what is left.
  const viewportNums = {
    clientWidth: num(de.clientWidth, "viewport.clientWidth"), clientHeight: num(de.clientHeight, "viewport.clientHeight"),
    innerWidth: num(innerWidth, "viewport.innerWidth"), innerHeight: num(innerHeight, "viewport.innerHeight"),
    devicePixelRatio: num(devicePixelRatio, "viewport.devicePixelRatio"), maxTouchPoints: num(navigator.maxTouchPoints, "viewport.maxTouchPoints"),
  };
  const scrollNums = {
    scrollWidth: num(de.scrollWidth, "documentScroll.scrollWidth"), clientWidth: num(de.clientWidth, "documentScroll.clientWidth"),
    horizontalOverflowPx: num(de.scrollWidth - de.clientWidth, "documentScroll.horizontalOverflowPx"),
    scrollHeight: num(de.scrollHeight, "documentScroll.scrollHeight"), clientHeight: num(de.clientHeight, "documentScroll.clientHeight"),
  };
${LAYOUT_REPORT_ELEMENT_SCAN}
  const css = (${LAYOUT_REPORT_CSS_WALK})(shadowRootsSeen, ${LAYOUT_REPORT_RULE_CAP}, ${LAYOUT_REPORT_RULE_DEPTH}, ${LAYOUT_REPORT_MEDIA_CHARS}, str, B);
${INCOMPLETE_NOTES}
  const htmlBg = val(getComputedStyle(de).backgroundColor);
  const bodyBg = body ? val(getComputedStyle(body).backgroundColor) : null;
  const clear = (c) => !c || c === "transparent" || B.sreplace.call(c, / /g, "") === "rgba(0,0,0,0)";
  const canvas = !clear(htmlBg) ? htmlBg : (!clear(bodyBg) ? bodyBg : "rgb(255, 255, 255) (browser default: neither html nor body paints one)");
  const href = str(location.href, URL_MAX);
  const ua = str(navigator.userAgent, UA_MAX);
  // Key order: scalars, totals and flags first, knownGaps next, the lists
  // LAST. The size trim below pops list rows until the document fits.
  const report = {
    url: href.value, urlTruncated: href.truncated,
    viewport: {
      clientWidth: viewportNums.clientWidth, clientHeight: viewportNums.clientHeight,
      innerWidth: viewportNums.innerWidth, innerHeight: viewportNums.innerHeight,
      devicePixelRatio: viewportNums.devicePixelRatio,
      userAgent: ua.value, userAgentTruncated: ua.truncated, maxTouchPoints: viewportNums.maxTouchPoints,
    },
    documentScroll: {
      scrollWidth: scrollNums.scrollWidth, clientWidth: scrollNums.clientWidth,
      horizontalOverflowPx: scrollNums.horizontalOverflowPx,
      scrollHeight: scrollNums.scrollHeight, clientHeight: scrollNums.clientHeight,
    },
    nonNumericFields: nonNumericFields, nonNumericFieldsTruncated: false,
    backgrounds: { html: htmlBg, body: bodyBg, canvas: canvas },
    listCap: CAP, listsTrimmedForSize: false,
    overflowingElementsTotal: overflowing.length, overflowingElementsListed: B.min(overflowing.length, CAP),
    fixedAndStickyTotal: stuck.length, fixedAndStickyListed: B.min(stuck.length, CAP),
    matchingMediaQueriesTotal: css.matching.length, matchingMediaQueriesListed: B.min(css.matching.length, CAP),
    unreadableStyleSheets: css.unreadableSheets, unreadableRules: css.unreadableRules, unloadedImports: css.unloadedImports,
    unevaluableMediaConditions: css.unevaluableConditions,
    cssRulesTruncated: css.ruleCapTruncations > 0, cssDepthTruncated: css.depthTruncations > 0,
    styleSheetsWalked: css.sheetsWalked, disabledSheetsSkipped: css.disabledSheets, sheetsSkippedByMedia: css.sheetsSkippedByMedia,
    adoptedStyleSheets: css.adoptedSheets, shadowRootStyleSheets: css.shadowSheets,
    cssWalkIncomplete: joinNotes(cssNotes),
    elementsScanned: nodes.length, scanTruncated: scanCapped,
    hiddenElementsSkipped: hiddenSkipped, zeroSizeElementsSkipped: zeroSizeSkipped,
    openShadowRoots: shadowRootCount, iframes: iframeCount, sameOriginIframes: sameOriginIframeCount,
    elementScanIncomplete: joinNotes(elementNotes),
    knownGaps: KNOWN_GAPS,
    overflowingElements: B.slice.call(overflowing, 0, CAP),
    fixedAndStickyElements: B.slice.call(stuck, 0, CAP),
    matchingMediaQueries: B.slice.call(css.listed, 0, CAP),
  };
  // Re-assigning a key the literal already carries keeps its position in the
  // key order, so the flag stays with the list it describes.
  report.nonNumericFieldsTruncated = nonNumericTruncated;
${FIT_TO_SIZE}
  return json;
  } catch (e) { return failed(e); }
})()`;
}

export const LAYOUT_REPORT_SCRIPT = buildLayoutReportScript();
