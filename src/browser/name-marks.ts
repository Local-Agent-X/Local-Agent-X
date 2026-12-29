/**
 * When a control's name now is still the one it had. Another name is another
 * control: "Save as draft" is not "Save", nor is "Postpone" "Post". What a page
 * writes beside a name is no other name: a counter in brackets and signs around
 * it. A clock in a name goes on by itself; that it is one is seen by looking twice
 * (`mayTick`), since "Invoice 13" is not "Invoice 12".
 */
import { sumsIn } from "./payment-stated.js";

/** Declares `onlyMarked(was, now)` and `butNumbers(name)`. In-page source. */
export const NAME_MARKS = String.raw`
	const wordsOf = (name) => name.replace(/[([{]\s*\d[\d.,+ ]*[)\]}]/g, " ").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
	const onlyMarked = (was, now) => { const words = wordsOf(was); return words.length > 0 && words.join(" ") === wordsOf(now).join(" "); };
	const butNumbers = (name) => name.replace(/\d+/g, "0").replace(/\s+/g, " ").trim().toLowerCase();
`;

const { onlyMarked, butNumbers } = new Function(`${NAME_MARKS} return { onlyMarked, butNumbers };`)() as { onlyMarked: (was: string, now: string) => boolean; butNumbers: (name: string) => string };

/** The same words, with at most a counter or signs beside them. */
export const sameButMarked = onlyMarked;

/** The same name but for numbers, none of them a sum of money: a clock, or another
 *  item of a list. It is a clock when it is yet another TICK_MS later. */
export const mayTick = (was: string, now: string): boolean =>
  was !== now && /\d/.test(was) && butNumbers(was) === butNumbers(now) && sumsIn(was).join() === sumsIn(now).join();
export const TICK_MS = 1_200;
