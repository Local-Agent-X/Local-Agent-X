/** The user's wish to see something before it goes out, as every pack that
 *  sends or posts says it. The rule itself is config/system-prompt.md's "Asked
 *  to see or hear it first": nothing is added when they did not ask, so no
 *  step of a pack stops for a yes of its own. */
export const SHOW_FIRST =
  "If the user asked to see or hear it first: show the whole text, the media or attachments, and who or where it goes to (read aloud on a voice call), end the turn, " +
  "and send or publish only after their yes. If they did not ask, add no confirmation of your own.";
