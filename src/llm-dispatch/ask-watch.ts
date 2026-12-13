/**
 * Was a model asked while this ran?
 *
 * The completion-gate table (canonical-loop/turn-loop/decide-outcome-gate-evidence.ts)
 * lets a gate's finding reach the working model as something the harness
 * observed only if no model was asked while the gate's body ran. It cannot
 * take the gate's word for that, so the two single-shot model seams (dispatch()
 * in llm-dispatch.ts, classifyWithLLM() in classifiers/classify-with-llm.ts)
 * count themselves here and the table reads the count. A watch follows its
 * awaits and everything it started, timers included, the way
 * net/egress-scope.ts does: work a body leaves running is still that body's.
 */
import { AsyncLocalStorage } from "node:async_hooks";

interface Watch {
  tag: string;
  asks: number;
  parent?: Watch;
}

const watches = new AsyncLocalStorage<Watch>();

/** Run `fn` under a watch. `asks()` is live: read it once what `fn` returned has settled. */
export function watchModelAsks<T>(tag: string, fn: () => T): { result: T; asks: () => number } {
  const watch: Watch = { tag, asks: 0, parent: watches.getStore() };
  return { result: watches.run(watch, fn), asks: () => watch.asks };
}

/** Called by a model seam on every ask, answered or not. Counts against every watch it runs under. */
export function noteModelAsk(): void {
  for (let watch = watches.getStore(); watch; watch = watch.parent) watch.asks++;
}

/** Whether this code runs under a watch tagged `tag`, or was started by code that did. */
export function insideWatch(tag: string): boolean {
  for (let watch = watches.getStore(); watch; watch = watch.parent) if (watch.tag === tag) return true;
  return false;
}
