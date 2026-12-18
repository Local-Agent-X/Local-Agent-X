# drive-mode

**Owns:** What makes a drive chat (the chat drive mode's orb opens, id `drive-…`) different from an ordinary one on the server: the desktop tools on its wire from the first message (`driveToolNamesFor`) and the drive brief in its system prompt (`driveModeSection`).
**Does not own:** The orb window and its hotkey → `desktop/src/drive-orb.ts`; the orb page, its listening and what it sends → `public/js/drive-orb.js`, `public/js/drive-orb/`; how a sentence said mid-turn reaches the turn → `src/chat-ws/inject-router.ts`; the computer tool itself → `src/tools/computer*.ts`; session modes → `src/session/mode.ts`.
**Entry:** `index.ts` — `isDriveSession`, `driveToolNamesFor` (read by `src/agent-request/prepare-request/tool-selection.ts`), `driveModeSection` (added by `src/context/system-prompt-builder.ts`).

## Invariants
- A drive chat is known by its id prefix alone (`DRIVE_SESSION_PREFIX`), never by a session mode: the modes are the phone protocol's (`src/broker-transport/vendor/`), which this repo does not change.
- Which tools a drive chat carries is a row fact, `screenshot: "desktop"` (`src/tool-policy/tool-policies.types.ts`), never a list of names here: a new desktop tool joins by its row.
- The brief is static (same bytes every message), so a drive chat's prompt prefix stays cached.
