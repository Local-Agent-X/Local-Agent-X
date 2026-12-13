// canonical-loop public sub-barrel: whether a reply promises a next action of
// its own ("I'll ...", "the next step is ..."), or says the request is not done
// and asks nothing (a dead end). tools/wrap-up.ts refuses a close that does
// either; it must not reach into turn-loop/ for them.
export { narrationPromisesFollowup } from "../turn-loop/p1-followup-detector.js";
export { deadEndClose, deadEndCloseRefusal } from "../turn-loop/dead-end-close.js";
export { closingTextAdvice } from "../turn-loop/closing-text-advice.js";
