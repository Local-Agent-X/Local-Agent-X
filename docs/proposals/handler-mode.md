# Handler mode: the plan

Handler mode is drive mode's name for the owner (2026-12-18): Agent X
steps aside, the orb stays on screen, and the owner, its handler, talks in
its ear while it works their computer. The code keeps its `drive-` names (`src/drive-mode/`,
`desktop/src/drive-orb.ts`); what the owner sees says Handler mode.

Eight items, in the order they land. Each is its own commit with its tests.

## 1. Read the app's controls (Windows first)

Screenshots are most of a step's cost and latency, and a click aimed at
pixels misses. Windows' UI Automation lists a window's buttons, fields,
links and text with names and rectangles: Calculator's 56 elements read in
48 ms, a Chrome window's 159 in 68 ms (prototype, 2026-12-18).

- A native reader (koffi over the UI Automation COM interfaces, no
  PowerShell: Defender's script scanner has blocked generated capture
  scripts before) in a worker thread, so a slow app never stalls the server.
- `computer` gains `controls`: the front window's (or a named window's)
  visible controls, one line each, with the point to click.
- `click` takes `control: "<name>"` in place of x/y: read fresh, matched by
  name, clicked at its centre. An ambiguous or missing name lists the
  candidates instead of guessing.
- `look: "controls"` on an action returns that list instead of a picture.
- The Handler mode brief prefers controls and keeps the screenshot for what has
  no name (images, canvases, games).

## 2. Know what is on screen without looking

Every Handler mode turn starts with one line: the front app's window title and,
when there is one, the selected text (UI Automation's text selection, so the
clipboard is never touched). "Rewrite this", "what does this error mean" and
"reply to this" then need no look first. The line rides on the turn's
message, not the system prompt, so the cached prefix is unchanged. Capped
in length, wrapped as external content.

## 3. Barge-in

**Done (2026-12-18).** "Stop" or "no, the other one" said while it acts
lands at once. "Stop" already stopped the turn (the orb's stop command), and
a reply still being written was already cut by any words (each adapter's
stream, `cutOffByUser`). What was missing were the actions already asked
for: now a drive turn's batch runs under a signal the user's words also fire
(`src/drive-mode/barge-in.ts`), so the action under way stops and says the
user spoke, and the rest are answered as not done. The orb shows replies
and does not speak them, so there is no speech to cut.

## 4. The Mac catches up

**Built, not yet run on a Mac (2026-12-18).** `windows`, `switch_to`,
tabs, `controls`, `control:"<name>"` and On Screen Now's selection on
macOS, through its Accessibility API (`src/tools/mac-accessibility.ts`),
the grant the computer tool already needs. CoreGraphics only orders the
apps; their windows' titles would need Screen Recording, which the server
does not hold. The reader runs in a process of its own
(`mac-accessibility-helper.ts`), so a native call that goes wrong ends it
and not the server. Off a Mac the tests prove the fork and the answers;
the Accessibility calls themselves need a run on a Mac: list windows,
switch to a minimized one, read Calculator's controls and click "7" by
name, switch to a Safari or Chrome tab by name, select text and ask about
"this".

## 5. Faster steps

Thinking off for Handler mode steps is the owner's call (asked, not decided). A
step's controls are cached for the window until it changes, so step two
does not re-read what step one read.

## 6. Hearing names right

The speech-to-text gets a vocabulary of the installed apps and the
quick-command words, so "open Premiere" is not heard as "open premier".

## 7. Remembering how an app works

When a step finds how an app does something ("export is Ctrl+M in
Premiere"), it is kept per app and offered the next time that app is in
front, through the existing skill store rather than a new one.

## 8. Yes by voice

Sends, purchases and deletes still ask. In Handler mode the question is asked
on the orb and a spoken "yes" answers the approval, instead of a card on a
window the owner cannot see.

## The name

User-facing text says Handler mode: the hotkey's notice, the orb page, the
settings row and the drive chat's title. Internal names stay as they are.
