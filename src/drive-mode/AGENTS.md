# drive-mode

**Owns:** What makes a drive chat (the chat drive mode's orb opens, id `drive-…`) different from an ordinary one on the server: its one tool, `computer` (`driveToolNamesFor`); its prompt, the required sections plus the drive brief (`driveKeepsSection`, `driveModeSection`); its low thinking depth (`driveEffort`); its `computer` calls running without an approval card (`driveSpeaksFor`); and the fast path that presses the key for a one-word command without a model turn (`quick-commands.ts`).
**Does not own:** The orb window and its hotkey → `desktop/src/drive-orb.ts`; the orb page, its listening and what it sends → `public/js/drive-orb.js`, `public/js/drive-orb/`; how a sentence said mid-turn reaches the turn → `src/chat-ws/inject-router.ts`; the computer tool itself → `src/tools/computer*.ts`; session modes → `src/session/mode.ts`.
**Entry:** `index.ts` — `isDriveSession`, `driveToolNamesFor` (read by `src/agent-request/prepare-request/tool-selection.ts`), `driveKeepsSection` and `driveModeSection` (`src/context/system-prompt-builder.ts`), `driveEffort` (`src/agent-request/prepare-request.ts`), `driveSpeaksFor` (`src/tool-execution/require-approval.ts`). `quick-commands.ts` — `runQuickCommand`, called by the chat handler in `src/server/lifecycle.ts`.

## Invariants
- A drive chat is known by its id prefix alone (`DRIVE_SESSION_PREFIX`), never by a session mode: the modes are the phone protocol's (`src/broker-transport/vendor/`), which this repo does not change.
- A drive chat carries `computer` alone (`DRIVE_TOOL`): it looks and acts. With more it reached for the shell and extra screenshots.
- The user's spoken command approves the drive chat's `computer` calls, nothing else (the owner's ruling, 2026-12-18). A profile that denies a call still denies it.
- The fast path is the owner commanding their own desktop, like the phone's remote control (`src/screen-stream/screen-input.ts`): it calls the input driver directly, behind the `computer` tool's switch (`enableComputerControl`), only when no turn is live, and adds the exchange to the chat so the next turn knows. Its commands are whole phrases; anything longer goes to the model.
- The brief is static (same bytes every message), so a drive chat's prompt prefix stays cached.
