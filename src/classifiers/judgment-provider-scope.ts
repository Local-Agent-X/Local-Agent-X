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

const scope = new AsyncLocalStorage<Resolver>();

/** Run `fn` with its build judgments on what `resolve` names. */
export function runWithJudgmentProvider<T>(resolve: Resolver, fn: () => T): T {
  return scope.run(resolve, fn);
}

/** The provider a build judgment here runs on, or undefined outside a
 *  build that named one. Asked at each judgment, so a change to the
 *  build's boss applies from the next one. */
export async function judgmentProviderInScope(): Promise<JudgmentProvider | undefined> {
  const resolve = scope.getStore();
  return resolve ? resolve() : undefined;
}
