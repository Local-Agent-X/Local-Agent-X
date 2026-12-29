# Chat input history: baseline and integration

## Independent baseline

`history-store.js`, `history-navigator.js`, `textarea-binding.js` and
`index.js` were first committed byte for byte as the independently written,
frozen standalone implementation (commit "chore(chat-input-history): the
independently written history modules, as frozen"). `index.js` is that
package's entry point. The app does not import it; it stays so the frozen
standalone tests still run against these modules unchanged.

## Changes made after the baseline

Every change to a baseline file is marked in that file's header comment
("Integration change (after the frozen baseline)"). In summary:

- `history-store.js`: an entry is `{ text, attachments, id, at }`, not a bare
  string. A file-only submission (blank text, at least one file) is accepted.
  A submission is stored once per `id`. Consecutive duplicates compare text
  and files. `records(scope)` and `replaceScope(scope, list)` were added;
  `entries(scope)` still returns strings.
- `history-navigator.js`: the draft saved when browsing starts includes the
  waiting files. A recalled entry brings back its own files. A change to the
  waiting files ends browsing. `prepareSnapshot(scope)` refreshes a scope
  from the open chat before browsing starts. `takeDraft()` hands the saved
  draft to the caller, and `recordSuccess` takes the entry's details.
- `textarea-binding.js`: the options `getAttachments`, `applyAttachments`,
  `onApplied` and `isOnEdgeRow`. With `isOnEdgeRow`, Up and Down recall only
  from the first or last visual row, so the caret still moves natively
  between soft-wrapped rows.

The baseline's own 52 tests also pass against the changed modules.

## Written for the integration

- `history-source.js`: a chat's recallable entries, built from its user rows
  (skipping rows marked `_noRecall`), plus injected messages the server
  accepted.
- `submissions.js`: sends waiting for the server's correlated acceptance
  (`message_accepted` for a turn; `inject_queued` / `inject_consumed` for a
  mid-turn message). A message is recorded once and only after acceptance.
  Replayed, stale, foreign and unknown acceptances are ignored. A send that
  ends without acceptance is offered back to the message box.
- `composer.js`: per-account, per-chat drafts and files; scope changes
  (new, select, delete, archive, remote removal, account change); the
  capture / revalidate / consume sequence `sendMessage` follows.
- `caret-rows.js`: tells whether the caret is on the first or last visual row
  of a soft-wrapped textarea.
- `own-words.js`: which stretches of a message box were typed and which were
  pasted, by the browser's own word for each edit, kept true through edits,
  undo, drafts, recall and a resend. A message with a paste names its pieces
  (`typedParts`).
- `boot.js`: mounts the composer on `#msg-input` once and exposes
  `window.laxComposer` to the classic scripts.

## Trade-offs and known limits

- Sending a recalled entry restores the draft it stood in for.
- Switching chats while browsing saves the draft from before browsing; edits
  made to a recalled entry are dropped.
- Messages written by the app (handoffs, build entry, feeds, declassify,
  progress, secret modal) are sent with `fromApp` and are not recalled. After
  a reload from the server they become recallable, because server rows do not
  carry the flag.
- A file with only a local path, and no server row naming it, is not
  recallable after a reload.
- Text typed during an upload wait while no chat is open stays in the
  no-chat draft.
- If the socket closes and the acceptance arrives only as a replay, it is
  ignored: the message is offered back to the box and may be sent twice.
- Changing the operator token (in this tab or another) counts as an account
  change and clears every draft and history.
