/** What a replayed result opens with (resolve-tool.ts answers an identical call
 *  from its earlier result). A leaf, so the model's view can read results under
 *  the note without importing the tool pipeline. */
export const REPEATED_CALL_NOTE = "[REPEATED CALL — identical to a tool call made earlier this session. Returning the previous result without re-executing. If you need fresh data, change the arguments. Otherwise, focus on the user's current question.]\n\n";

/**
 * The result under any replay notes. The newest identical call is itself a
 * replay from the second repeat on, so its result already opens with the
 * note: replayed as it stood, every repeat came back one note longer than the
 * last. The model paid for the growing text, and the loop guard, which ends a
 * turn on "same call, same result", saw a new result each time: a chat called
 * `build_plan_resume` 56 times and nothing stopped it (2026-11-26).
 */
export function withoutRepeatNote(result: string): string {
  let rest = result;
  while (rest.startsWith(REPEATED_CALL_NOTE)) rest = rest.slice(REPEATED_CALL_NOTE.length);
  return rest;
}
