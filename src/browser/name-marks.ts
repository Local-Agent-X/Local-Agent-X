/**
 * When a control's name now is still the one it had. Another name is another
 * control: "Save as draft" is not "Save", nor "Zoom -" "Zoom +". What a page draws
 * beside a name is no other name: a bullet, an arrow, an asterisk, an icon, and a
 * counter in brackets, except on a button that sends, deletes or pays, where how
 * many is what is agreed to. Nor is a clock in the name of any other button, once it
 * was seen to go on by the time that passed.
 */
import { sumsIn } from "./payment-stated.js";
import { COMMIT_KINDS } from "../tools/browser-tools/commit-names.js";

/** Declares `onlyMarked(was, now, counts)`, `sameClock(was, now)`, and
 *  `wentOn(was, now, ms)`. `counts`: a counter in brackets is no part of the name. In-page source. */
export const NAME_MARKS = String.raw`
	const DECORATION = /[\p{Co}\uFE0E\uFE0F\u2022\u00B7\u2219\u25A0-\u25A3\u25AA\u25AB\u25B2-\u25CF\u25E6\u2605\u2606\u2190-\u21FF\u2039\u203A\u00AB\u00BB*\u2026]|\.{3}/gu;
	const plainName = (name, counts) => (counts ? name.replace(/[([{]\s*\d[\d.,+ ]*[)\]}]/g, " ") : name).replace(DECORATION, " ").replace(/\s+/g, " ").trim().toLowerCase();
	const decorationOf = (name) => (name.match(DECORATION) || []).sort().join("");
	const onlyMarked = (was, now, counts) => {
		const plain = plainName(was, counts), before = decorationOf(was), after = decorationOf(now);
		return /[\p{L}\p{N}]/u.test(plain) && plain === plainName(now, counts) && (!before || !after || before === after);
	};
	const CLOCK = /(?<![\d:])\d{1,2}(?::\d{2}){1,2}(?![\d:])|(?<![\p{L}\p{N}])\d+ ?(?:s|secs?|seconds?)(?![\p{L}\p{N}])|[([{]\s*\d+\s*[)\]}]/giu;
	const clockOf = (name) => {
		const found = name.match(CLOCK) || [];
		return found.length === 1 ? { rest: plainName(name.replace(CLOCK, "0"), false), seconds: found[0].match(/\d+/g).reduce((sum, part) => sum * 60 + Number(part), 0) } : null;
	};
	const sameClock = (was, now) => { const a = clockOf(was), b = clockOf(now); return !!a && !!b && a.rest === b.rest && a.seconds !== b.seconds; };
	const wentOn = (was, now, ms) => sameClock(was, now) && Math.abs(Math.abs(clockOf(was).seconds - clockOf(now).seconds) - ms / 1000) <= 1;
`;

type InPage = { onlyMarked: (was: string, now: string, counts: boolean) => boolean; sameClock: (was: string, now: string) => boolean };
const inPage = new Function(`${NAME_MARKS} return { onlyMarked, sameClock };`)() as InPage;

/** Whether a press on a control of this name sends, publishes, deletes or pays: a
 *  number in it is part of what is agreed to. */
export const commitsByName = (name: string): boolean => COMMIT_KINDS.some((kind) => kind.risk !== "network-write" && (kind.control.test(name) || kind.phrase.test(name)));

/** The same name, with at most decoration or a counter beside it. `counts`: whether a
 *  counter is beside the name, and no part of it. */
export const sameButMarked = (was: string, now: string, counts = !commitsByName(was)): boolean => inPage.onlyMarked(was, now, counts);

/** The same name with another time on its clock: it goes on, if it is another by as
 *  much as passed when it is read again TICK_MS later. */
export const mayTick = (was: string, now: string): boolean => !commitsByName(was) && inPage.sameClock(was, now);
export const TICK_MS = 1_200;

/** Numbers in a row that go on by themselves: a clock time, an age, and a small count of
 *  what is left or of who is looking. */
const GOES_ON = new RegExp([
  String.raw`(?<![\d:])\d{1,2}(?::\d{2}){1,2}(?![\d:])`,
  String.raw`(?<![\d.,])\d+ ?(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?|years?) ago\b`,
  String.raw`(?<![\d.,/#-])\d{1,3}(?= (?:(?:people|person|others?|users?) (?:are |is )?)?(?:left|remaining|viewing|watching|looking)\b)`,
].join("|"), "giu");
const standing = (row: string): string => JSON.stringify([row.replace(GOES_ON, "0").replace(/\s+/g, " ").trim().toLowerCase(), sumsIn(row)]);

/** Whether a row's text is another only by such numbers. Every other number is part of
 *  what the row is: a sum, a date, an order's own. */
export const sameRowGoingOn = (was: string, now: string): boolean => standing(was) === standing(now);
