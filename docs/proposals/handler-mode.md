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

**Guided permission setup, built, not yet run on a Mac (2026-12-19).** On a
Mac missing Accessibility, Screen Recording or the Microphone, the Handler
hotkey opens a sheet instead of the orb (`desktop/src/mac-permission-sheet.ts`,
`public/mac-permissions.html`): a card per grant with Allow, turning to Done
as soon as macOS reports it. Allow asks macOS the one way each grant allows
(the microphone prompt; the Accessibility trust prompt; a capture attempt for
Screen Recording, which is what lists an app), opens that grant's System
Settings pane, and for the two switched on in a list shows a panel at the
bottom of the screen with Agent X's tile to drag into it. Screen Recording
applies only after a restart, so once it is asked for the sheet offers Quit &
Reopen; with every grant in, Continue starts Handler mode. Settings' System
Permissions card has a Set up button while one is missing. The tests prove
the flow with macOS mocked; the prompts, the drag into the list and the
restart need a run on a Mac.

## 5. Faster steps

**Measured, nothing left to cut cheaply (2026-12-19).** Over 333 Handler
mode steps from the owner's chats, a step's model call is a median 3.0 s at
the low effort Handler mode already sends (`driveEffort`); an action after
the controls work is ~0.1 s, and a controls read 50-90 ms, so the cache
first planned here would save under 2%. Thinking cannot go off on Opus 5.5
(the API rejects it), and on an isolated A/B (four desktop tasks, three runs
each) Sonnet 5.5 at low was no faster than Opus 5.5 (9.5 s vs 10.5 s a task,
both 12/12). Old screenshots already leave the view
(`src/canonical-loop/turn-loop/supersede-screenshots.ts`); a long chat's
history adds about 0.5 s a step. What is left is fewer steps per task.

The A/B found that the Claude CLI path never passed effort; it now does
(`src/anthropic-client/stream-cli/cli-effort.ts`), which matters only where
the CLI carries the chat.

**Other providers (2026-12-19, same four tasks, three runs each, all at low).**
Median a task: Opus 5.5 9.6 s, Grok 4.7 10.8 s, GPT-6.1 Terra 13.4 s and
GPT-6.2-Sol 13.6 s on OpenAI's priority tier (18.1 s standard), GPT-6.3-Astra
16.5 s priority, GPT-6-Luna 17.2 s priority. Every GPT model waits 2-3 s for
its first output token on the standard tier against ~1 s for Opus and Grok;
priority cuts about a quarter; Handler mode turns on GPT now ask for it
(`driveServiceTier`, the owner's call: it draws more of the plan's usage, so
ordinary chats do not). Grok 4.3 failed 5 of 12 by claiming
a result it never typed; grok-4.20 without reasoning is fast per step but
took 9 steps and mistyped once. The computer tool's "call screen_size FIRST"
cost GPT a step on most tasks; it now asks only before absolute pixels.

## 6. Hearing names right

**Built (2026-12-19).** The orb's listener is told the names to expect
(`src/drive-mode/vocabulary.ts`): the open windows' titles split into names,
front first, then the installed apps (`src/tools/installed-apps.ts`: the
desktop's shortcuts, the Store apps, the Start menu; the Applications folders
on the Mac; launcher entries on Linux). The GPU sidecar's Whisper takes as many
as fit beside the agent's last reply as `hotwords`
(`python/voice/_server/vocabulary.py`); OpenAI and Groq get them as a
`prompt`, Mistral as `context_bias`; local sherpa-onnx Whisper takes no prompt
and hears without them.

Before it, the owner's Handler chats came back with "quad code" for Claude
Code and "YouTube shirt" for a short. On Kokoro voices (20 commands x 3
voices, large-v3-turbo), names were right 51 of 60 without the list and 55
with it; "Switch to Clawed Code" (2 of 3) went away. Short commands ("down",
"pause") came out the same. As a bare list the names made Whisper Title Case
dictation ("Type Hello World") and run words together ("OpenQBittorrent"), so
they are sent inside a sentence that ends in ordinary speech, which kept the
names and dropped both. The quick-command words are not sent: they are
common words Whisper already hears, and the list's room is better spent on
names. Not covered: the owner's own name (there is no setting that holds it).

## 7. Remembering how an app works

When a step finds how an app does something ("export is Ctrl+M in
Premiere"), it is kept per app and offered the next time that app is in
front, through the existing skill store rather than a new one.

Built (2026-12-19):

- **Kept.** A Handler turn of four or more `computer` steps is now reviewed
  after the turn like any other (before, the review wanted two distinct tools,
  and a Handler turn has one). The review proposes what it found about the app
  with `app` set to the app's name; the procedure is written to the learned
  store with `app:` in its SKILL.md.
- **Same rules as every learned procedure.** It starts as a draft; the Keep
  card comes once two conversations found the same thing, and three make it
  active on their own. A draft, discarded or tampered procedure is never
  offered.
- **Offered.** While a window whose title names the app is in front, a kept
  procedure for it (up to three) is in the turn's On Screen Now section as a
  harness note, whole: a Handler turn has no `protocol` tool to load one with,
  and "export this" is too few words for the wording match.

## 8. Yes by voice

Sends, purchases and deletes still ask. In Handler mode the question is asked
on the orb and a spoken "yes" answers the approval, instead of a card on a
window the owner cannot see.

Built (2026-12-19), as a setting (the owner's call): **Handler mode asks
before sending, buying or deleting** (`handlerAsksFirst`, Settings →
Security, on by default). Off, the spoken command is the approval for those
steps too, as for every other Handler step.

- **Which steps ask** (`src/drive-mode/confirm.ts`): a click on a control the
  app names Send, Buy now, Place order, Pay, Delete, Empty Recycle Bin and the
  like (a fact from the app, through `control: "<name>"`), and any step the
  model marks with `commits` ("send the email to Sam"), which also covers a
  shortcut such as Ctrl+Enter or a click by pixels. The brief tells the model
  to set it. Either signal asks; an extra question costs a "yes".
- **The question** is the approval card's first sentence ("Should I click
  “Buy now”?"), shown in the orb's bubble with "Say yes or no" in the pill. It
  asks on every autonomy profile while the setting is on.
- **The answer**: a plain spoken yes ("yes", "go ahead", "send it") while one
  card waits approves it and does not reach the turn as words
  (`src/chat-ws/inject-router.ts`). Anything else said dismisses the card and
  goes to the turn, as a typed reply does in any chat; with two cards waiting,
  a yes answers neither. The card in Agent X's window works too.
- **Not covered**: a pixel click on a Buy button the model does not mark.
  Reading the control under the pointer before every click would cost each
  step a window read.

## 9. Playing a game

A model step takes seconds and a game wants keys a fraction of a second
apart, so one press per step could not walk a platformer (2026-12-20). In
three stages, each useful alone:

1. **Timed key sequences. Built (2026-12-20).** `press` takes `hold_ms`, and
   `computer` action `sequence` plays a short timed plan from one call (hold
   right 0-1200 ms, jump at 400 and 900 ms): `src/tools/key-sequence.ts`,
   played by `playKeyEdges` in `src/tools/input-driver.ts`. A tool action, so
   every provider sends it.
2. **A live local watcher. Built, not yet run live (2026-12-20).** The desktop
   app keeps a live stream of a display in a hidden window
   (`desktop/src/screen-watch.ts`) and checks small grayscale grids of it
   about 30 times a second (`screen-watch-detect.ts`). `until: "still"` or
   `until: "changes"` (with an area) on `sequence` or `wait` stops the action
   the moment that happens, with no model call (`src/tools/screen-watch.ts`).
   Looks take the stream's current frame instead of a fresh capture. Needs
   the desktop app; the tests cover the detectors and the server side with the
   app mocked, so the stream itself needs a run on Windows and on a Mac.
3. **A live-video model.** Not started. Providers with streaming video input
   (Gemini Live, OpenAI Realtime) would take stage 2's stream; the others keep
   stages 1 and 2. Billed per use through API keys, not a chat plan.

## The name

User-facing text says Handler mode: the hotkey's notice, the orb page, the
settings row and the drive chat's title. Internal names stay as they are.
