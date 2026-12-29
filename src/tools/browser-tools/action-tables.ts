/**
 * Browser action classification tables — the single source of truth for which
 * `browser` actions reset stall state, which are tracked for progress, which
 * are read-only (this also drives the tool's `effect` class), and which are
 * blocked while a human-verification challenge is on screen.
 *
 * Imported by index.ts (dispatcher + effect class) and gates.ts (gate
 * pipeline). An action name must appear in exactly one of these definitions —
 * never copied into a second list.
 *
 * IMMUTABILITY IS PART OF THE GATE. These are exported, and `const` binds the
 * reference, not the contents: a plain exported Set lets ANY importer call
 * `HUMAN_VERIFICATION_BLOCKED_ACTIONS.delete("evaluate")` and un-gate evaluate
 * on a CAPTCHA page, process-wide, for the life of the process.
 *
 * An earlier version tried to close that by shadowing add/delete/clear as own
 * frozen properties on the Set. That DID NOT WORK, and its test could not
 * notice: `Object.freeze` does not protect a Set's internal [[SetData]], and
 * `Set.prototype` was untouched, so
 * `Set.prototype.delete.call(TABLE, "evaluate")` — or `.clear.call(TABLE)` —
 * still emptied the table process-wide while the shadowed own methods dutifully
 * threw. The fix is not to harden a Set but to STOP EXPORTING ONE: the Set is
 * closed over inside sealedTable and no reference to it ever escapes, so there
 * is no receiver for any `Set.prototype.*` method to act on. Every call site
 * uses `.has()` or iteration, which is all ActionTable exposes.
 */

/** The read-only surface every consumer of these tables actually uses. Not a
 *  `ReadonlySet`: that type is satisfied by a real Set, and a real Set is
 *  exactly what must never leave this module. */
export interface ActionTable {
  has(action: string): boolean;
  readonly size: number;
  [Symbol.iterator](): IterableIterator<string>;
}

/** A table whose membership no importer can change — see the header. The Set
 *  lives only in this closure; the returned object is frozen and hands out
 *  nothing but answers and an iterator. */
export function sealedTable(values: Iterable<string>): ActionTable {
  const set = new Set(values);
  return Object.freeze({
    has: (action: string): boolean => set.has(action),
    size: set.size,
    [Symbol.iterator]: (): IterableIterator<string> => set.values(),
  });
}

// Actions that establish a fresh page context — clear stall state, don't compare.
// close_tab counts: closing the active tab moves the agent onto a different page.
// emulate counts too: it drops the session's browser context and re-opens the
// current URL in a new (emulated) one, so the page it lands on is a fresh
// context whose fingerprint has nothing to be compared against.
export const RESET_ACTIONS = sealedTable(["navigate", "new_tab", "switch_tab", "close_tab", "close", "emulate"]);
// Advancing actions where "page never changed" means the agent is stuck.
// Click-style actions AND local edits (fill / select / scroll) all count: the
// enriched fingerprint (interactions.ts) tracks value length, scroll position,
// checked/selected state, and aria-expanded, so a PRODUCTIVE edit moves the
// fingerprint (never false-trips) while a dead one that changes nothing is
// still caught — this tracker is the ONLY browser-layer spin bound. Only pure
// READS (snapshot / observe / extract / screenshot / info / tabs) are excluded:
// a read never "tries to move the page", and blocking the agent's own
// re-perceive recovery move with the stall error is the opposite of helpful.
// upload counts too: a file landing in an input moves its value, so a dead
// one that changed nothing is caught like a dead fill.
export const TRACKED_ACTIONS = sealedTable(["click", "click_text", "fill", "select", "upload", "scroll", "press", "act"]);
// layout_report belongs here: it evaluates a fixed script that reads geometry,
// computed style, stylesheets and matching media queries. The tool's declared
// effect class for it is "read-only"; the no-mutation proof and its limits are
// in test/browser-layout-report-script.test.ts.
// images too: a fixed script that reads the page's pictures (browser/page-images.ts).
export const READ_ONLY_ACTIONS = sealedTable(["snapshot", "extract", "screenshot", "tabs", "info", "observe", "read_console", "read_network", "read_response", "history", "bookmarks", "layout_report", "images"]);
// Actions whose result is the browser's own lists (where the user has been,
// what they saved, what is open or downloaded), not the page it is on: the
// content is private like any page's, and no one site holds it
// (tool-execution/private-read-record.ts).
export const BROWSER_LIST_ACTIONS = sealedTable(["tabs", "history", "bookmarks", "downloads"]);
// Page-script evaluation is inspection-only (Chromium enforces it; Firefox and
// WebKit go by the script's spelling, browser/inspect-script.ts), but a
// challenge page is no place to run a model's script. Dialog responses can
// advance a challenge. Keep escape and observation actions available while the
// user completes verification.
//
// Two more are blocked here despite not being "advancing" actions:
//   - emulate destroys the session's browser context and re-navigates, which
//     would throw away a challenge the user is part-way through solving;
//   - layout_report executes script in the challenge page. The script is fixed
//     and read-only, but a challenge page is the one place where running ANY
//     script is worth refusing, and the diagnostic is worthless on a challenge
//     interstitial anyway. It is therefore the ONE read-only action that is
//     blocked here (pinned as such in action-tables.test.ts).
export const HUMAN_VERIFICATION_BLOCKED_ACTIONS = sealedTable([
  ...TRACKED_ACTIONS,
  "evaluate",
  "dialog_accept",
  "dialog_dismiss",
  "emulate",
  "layout_report",
  "images",
]);
// How the security kernel judges each action: the browser's policy row reads
// its write list from PAGE_WRITE_ACTIONS (tool-policy/tool-policies.network.ts
// `ariAction`), so a taint policy that denies writes sees them, and
// action-tables.test.ts holds every action in the tool's enum to exactly one
// of these two tables — a new action without a verdict fails the build.
//
// A write carries model-chosen bytes into the page or commits state: a click
// (by ref or by text), a typed or selected value, a local file handed to the
// page's file chooser, page script, an `act` instruction, a prompt() answer,
// a bookmark (the model's title and url into a persistent store), and
// releasing a download from quarantine onto disk.
export const PAGE_WRITE_ACTIONS = sealedTable([
  "click", "click_text", "fill", "select", "upload", "press", "evaluate", "act", "dialog_accept", "bookmark_add", "release_download",
]);
// What acts on the page a person has open, for the pages where that is asked
// about first (browser/sensitive-pages.ts): every write but the two that only
// put something on this computer, and emulate, which drops the page's login. A
// list of its own there left out `press`, so Enter on a bank's page ran unasked.
const WRITES_ON_THIS_COMPUTER = ["bookmark_add", "release_download"];
export const PAGE_ACTING_ACTIONS = sealedTable([
  ...[...PAGE_WRITE_ACTIONS].filter((action) => !WRITES_ON_THIS_COMPUTER.includes(action)), "emulate",
]);
// A get moves to or reads a page: navigation (the URL still goes through the
// outbound scans as a GET), every read-only action, a scroll, the download
// list, and dismissing a dialog (no value reaches the page). emulate is a get
// on purpose: it re-opens the current URL in a new context, and as a write it
// would be denied under web taint — right after browsing, the only time a
// mobile re-render is wanted.
export const PAGE_GET_ACTIONS = sealedTable([
  ...RESET_ACTIONS, ...READ_ONLY_ACTIONS, "scroll", "downloads", "dialog_dismiss",
]);
