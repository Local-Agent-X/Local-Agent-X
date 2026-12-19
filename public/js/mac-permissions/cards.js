// What the macOS permission sheet (public/mac-permissions.html) says for each
// grant, from the statuses the desktop reports (desktop/src/mac-permissions.ts).
// Pure, for tests.

export const PERMISSIONS = [
  { kind: 'accessibility', title: 'Accessibility', why: 'Lets Agent X move the mouse and type for you.', icon: '⌨️' },
  { kind: 'screen', title: 'Screen Recording', why: 'Lets Agent X see the window it is working in.', icon: '🖥️' },
  { kind: 'microphone', title: 'Microphone', why: 'Lets Agent X hear what you ask it in Handler mode.', icon: '🎙️' },
];

/** One card: done, waiting on macOS after Allow, or Allow. */
export function cardView(kind, state, asked) {
  const status = state && state.statuses ? state.statuses[kind] : undefined;
  if (status === 'granted') return { done: true, button: 'Done', note: '' };
  if (kind === 'screen' && state && state.reopenNeeded) {
    return { done: false, button: 'Open again', note: 'Switch Agent X on in the list, then Quit & Reopen: macOS applies it after a restart.' };
  }
  if (status === 'restricted') return { done: false, button: 'Allow', note: 'Your Mac’s administrator manages this one.' };
  if (asked) return { done: false, button: 'Open again', note: 'Switch Agent X on in the list that opened.' };
  return { done: false, button: 'Allow', note: '' };
}

/** The sheet's own button: Continue once every grant is in, Quit & Reopen when
 *  only a restart is left for Screen Recording, else nothing to press yet. */
export function footerView(state) {
  const statuses = (state && state.statuses) || {};
  const missing = PERMISSIONS.filter((p) => statuses[p.kind] !== 'granted').map((p) => p.kind);
  if (missing.length === 0) return { action: 'continue', label: 'Continue' };
  if (state && state.reopenNeeded && missing.length === 1 && missing[0] === 'screen') {
    return { action: 'reopen', label: 'Quit & Reopen' };
  }
  return { action: 'none', label: `${PERMISSIONS.length - missing.length} of ${PERMISSIONS.length} allowed` };
}

/** The drag panel's line for the grant it helps with. */
export function dragLine(kind, appName) {
  const permission = PERMISSIONS.find((p) => p.kind === kind);
  return `Drag ${appName || 'Agent X'} into the list above to allow ${permission ? permission.title : 'it'}, then switch it on.`;
}
