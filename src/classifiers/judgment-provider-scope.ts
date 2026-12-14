/**
 * Which model a build's judgments run on.
 *
 * A build's judgments (the advisor, chunk review, scenario judge, step
 * planner) ran on the global default model, whatever the build's own
 * models were. A build now names its boss (auto-build/build-models.ts), and
 * opens this scope around its loop with a resolver for it: a build judgment
 * made inside the scope with no provider of its own runs on what the
 * resolver returns. The classifier owns the hook so it never imports the
 * build engine; the build supplies the answer.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface JudgmentProvider { provider: string; apiKey: string; model: string }
type Resolver = () => Promise<JudgmentProvider | undefined>;
/** Told when a judgment on the resolved provider got no answer back at all
 *  (an error, an empty reply, a timeout, its breaker open), never for an
 *  answer that would not parse: that model was reached. */
type OnSilent = (provider: JudgmentProvider) => void;

const scope = new AsyncLocalStorage<{ resolve: Resolver; onSilent?: OnSilent }>();

/** Run `fn` with its build judgments on what `resolve` names. */
export function runWithJudgmentProvider<T>(resolve: Resolver, fn: () => T, onSilent?: OnSilent): T {
  return scope.run({ resolve, ...(onSilent ? { onSilent } : {}) }, fn);
}

/** A build judgment on `provider` got no answer back (classify-with-llm.ts). */
export function noteJudgmentSilence(provider: JudgmentProvider): void {
  try { scope.getStore()?.onSilent?.(provider); } catch { /* the build's check never fails a judgment */ }
}

/** The provider a build judgment here runs on, or undefined outside a
 *  build that named one. Asked at each judgment, so a change to the
 *  build's boss applies from the next one. */
export async function judgmentProviderInScope(): Promise<JudgmentProvider | undefined> {
  const store = scope.getStore();
  return store ? store.resolve() : undefined;
}
