// Sub-barrel: the opening of a chat's next message, read ahead on a local
// model. In-orbit consumers (the idle work after a turn) import this instead
// of the full index, which pulls in the turn loop.
export { hasOpeningBuilder, readOpeningAhead, type OpeningRead } from "../chat-runner/opening-read.js";
