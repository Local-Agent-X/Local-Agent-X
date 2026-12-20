/**
 * Data Lineage — the numbers a session's own commands printed.
 *
 * Fourth axis beside taint (our secrets), the external-ingestion mark
 * (off-box content) and task artifacts (files the agent made): which numbers
 * did a command this session RAN put in front of it, on its output or in a
 * file it wrote (`python simulation.py > results.txt`)? The figures check
 * (canonical-loop/figure-check-run.ts) reads it: a write-up figure that is a
 * number the run computed has no outside source to re-acquire it from, so a
 * verifier sent to look one up on the web spends its whole budget and fails
 * (2026-12-19: three verifiers per experiment write-up of a simulation, five
 * minutes each, cut off by the wall clock or a restart). What the record says
 * is a fact, never a guess about the number: that exact value was printed.
 *
 * A number is kept by its value, so `0.4200` and `0.42` are one. A figure
 * written to fewer decimals than the command printed (46.55 for 46.5501)
 * matches when rounding the printed value gives it. Either way the figure must
 * carry at least MIN_SIGNIFICANT_DIGITS significant digits: a command's output
 * is full of small numbers (line numbers, sizes, counts), and "12%" in a
 * report is not shown to be computed by a `12` in some listing.
 *
 * In memory and sticky for the session's life, like its siblings, and carried
 * from a child session to the one it reports to with them
 * (delegated-session-lineage.ts returnSessionLineage, handler-completion.ts,
 * agents/personal-ask-lineage.ts).
 */

/** Distinct values kept per session; beyond it new ones are not recorded, so
 *  a figure may be checked that need not be, never the reverse. */
export const MAX_NUMBERS_PER_SESSION = 20_000;
/** Characters of one output read for numbers. */
export const MAX_SCANNED_CHARS = 1_000_000;
/** Significant digits a figure needs before a printed number can account for it. */
export const MIN_SIGNIFICANT_DIGITS = 3;

/** A number as written: thousands groups, or plain digits, with decimals. */
const NUMBER = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;

/** sessionId → the printed values, as written with grouping commas removed. */
const printed = new Map<string, Set<string>>();

function plain(written: string): string {
	return written.replace(/,/g, "");
}

/** Record every number in `text`, which a command this session ran printed or wrote. */
export function recordCommandNumbers(sessionId: string, text: string): void {
	if (!sessionId || !text) return;
	let set = printed.get(sessionId);
	if (!set) printed.set(sessionId, set = new Set());
	for (const m of text.slice(0, MAX_SCANNED_CHARS).matchAll(NUMBER)) {
		if (set.size >= MAX_NUMBERS_PER_SESSION) return;
		set.add(plain(m[0]));
	}
}

function significantDigits(digits: string): number {
	return digits.replace(".", "").replace(/^0+/, "").length;
}

/**
 * Was the number in `figure` ("−1.070701 s", "$1,204", "17.3%") printed by a
 * command this session ran, as written or to more decimals? False for a figure
 * with too few significant digits to tell.
 */
export function commandPrinted(sessionId: string, figure: string): boolean {
	const set = printed.get(sessionId);
	if (!set || set.size === 0) return false;
	const written = figure.match(NUMBER)?.[0];
	if (!written) return false;
	const digits = plain(written);
	if (significantDigits(digits) < MIN_SIGNIFICANT_DIGITS) return false;
	const value = Number(digits);
	const decimals = digits.split(".")[1]?.length ?? 0;
	for (const p of set) {
		const n = Number(p);
		if (n === value) return true;
		const more = (p.split(".")[1]?.length ?? 0) > decimals;
		if (more && n.toFixed(decimals) === value.toFixed(decimals)) return true;
	}
	return false;
}

/** Carry a child session's printed numbers to the session it reports to. */
export function propagateCommandNumbers(fromSessionId: string, toSessionId: string): void {
	if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
	const from = printed.get(fromSessionId);
	if (!from || from.size === 0) return;
	let into = printed.get(toSessionId);
	if (!into) printed.set(toSessionId, into = new Set());
	for (const p of from) {
		if (into.size >= MAX_NUMBERS_PER_SESSION) return;
		into.add(p);
	}
}

/** Test hook: forget every session's numbers. */
export function _resetCommandNumbersForTests(): void {
	printed.clear();
}
