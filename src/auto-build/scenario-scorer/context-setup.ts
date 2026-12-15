/**
 * The judge's setup before a scenario's first step: the app as the scenario's
 * **Context:** says it starts.
 *
 * Every scenario opens the app fresh, with nothing saved (a new browser
 * context, or the Android app's data cleared). A Context that says what the
 * app already holds ("The app has one habit, "Read 20 minutes", with no days
 * ticked") was never read: the parser dropped the field, step 1 looked for a
 * card that did not exist, and four scenarios of a build failed an app that
 * did what they asked (habit tracker, 2026-12-15). The setup is taken through
 * the app, as the steps are, so an app that cannot reach the starting state
 * fails here for that reason. The setup itself runs in driver.ts
 * (runContextSetup), beside the steps.
 */

/** The index a setup step is recorded under, before step 1. */
export const SETUP_STEP_INDEX = 0;

/** What the planner is asked to do before step 1, or null when the scenario states no Context. */
export function contextSetupText(context: string): string | null {
  const stated = context.trim();
  if (!stated) return null;
  return (
    `Before step 1 (setup): the app has just opened fresh, with nothing saved. Make it match the scenario's starting ` +
    `state, using the app as a person would (add what it says already exists, tick or choose what it says is): ` +
    `"${stated}". Take no action for what is not the app's own data (the person, the device, the date), or when the ` +
    `app already matches; then say done.`
  );
}

/** How a step is named where the builder and the judge read it: "the setup" or "step N". */
export function stepName(index: number): string {
  return index === SETUP_STEP_INDEX ? "the setup before step 1" : `step ${index}`;
}
