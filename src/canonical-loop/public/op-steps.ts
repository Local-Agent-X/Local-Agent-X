/**
 * canonical-loop public sub-barrel: a committed op as a list of steps, for
 * watching a run again after it ended (an agent's Activity, agents/activity.ts).
 * Its source reads the op store through the canonical row→message adapter,
 * which is why it lives inside canonical-loop and is exported here.
 */
export { readOpSteps, type OpReplay, type OpStep } from "../turn-loop/op-steps.js";
