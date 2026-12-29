import { expect, it } from "vitest";
import { MAX_STATE_CHANGES, mergeStateChanges, type StateChange } from "./state-changes.js";
import type { AppState } from "./types.js";

// Copying the values for every change took 1.1 to 2.4 s here, and holds the server's one
// thread; copying them once takes about 20 ms. The line is far from both.
it("copies an app's values once for a whole request, however many changes it holds", () => {
  const KEYS = 40_000;
  const componentValues = Object.fromEntries(Array.from({ length: KEYS }, (_, i) => [`key${i}`, `v${i}`]));
  const before: AppState = { componentValues, actionQueue: [], metadata: { lastAgentUpdate: 0, lastUserUpdate: 0, version: 1 } };
  const changes: StateChange[] = Array.from({ length: MAX_STATE_CHANGES }, (_, i) => ({ actionId: `c${i}`, values: { [`new${i}`]: i }, base: { [`new${i}`]: null } }));
  const started = performance.now();
  const { state, results } = mergeStateChanges(before, changes, "user", 5, () => true);
  expect(performance.now() - started).toBeLessThan(500);
  expect(results.every((r) => r.status === "applied")).toBe(true);
  expect(Object.keys(state.componentValues)).toHaveLength(KEYS + MAX_STATE_CHANGES);
  expect(state.metadata).toMatchObject({ version: 1 + MAX_STATE_CHANGES, lastUserUpdate: 5 });
  expect(Object.keys(before.componentValues)).toHaveLength(KEYS);
});
