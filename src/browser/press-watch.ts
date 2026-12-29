/**
 * Whether the presses made here are judged as they are made (press-guard.ts, which
 * runs the browser tool's actions this way). Apart from the judging itself, which
 * loads everything a page is read with: whoever only presses asks here.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const watched = new AsyncLocalStorage<true>();

export const whileJudged = <T>(run: () => Promise<T>): Promise<T> => watched.run(true, run);
export const pressesAreJudged = (): boolean => watched.getStore() === true;
