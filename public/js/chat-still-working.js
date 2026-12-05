// The caption that says a live reply is not the final answer yet, under its
// last text (chat-render-artifacts.js _buildLiveAssistantInto draws the
// bubble; finalizeLiveMessageInPlace removes the caption from the finished row).
//
// The model wrote something and moved on to tools (a question it chose to
// keep working past, a plan before the work): without the caption the text
// reads as the finished answer while the stop button alone says otherwise. It
// sits right under the last text, not at the row's end, because that is where
// the reader stopped.
//
// A figures check holding the turn's "done" (src/canonical-loop/
// figure-check-note.ts) is the commonest such wait, and it comes right after
// the final-sounding text: its note takes the caption's place, at once and
// saying what is left, instead of sitting further up the bubble while the
// reply below it read as finished (2026-12-04).
//
// Exposes (global): heldByFiguresCheck(notices), placeStillWorking(bodyEl, holding)

// The figures note holding the turn, if one is: checking or correcting.
function heldByFiguresCheck(notices) {
  return (notices || []).find(n => n && n.kind === 'figures' && (n.status === 'checking' || n.status === 'correcting')) || null;
}

// Put the caption under the last answer text: the holding figures note when
// there is one, else the plain "still working" line. No answer text, no caption.
function placeStillWorking(bodyEl, holding) {
  const texts = bodyEl.querySelectorAll('.block-text');
  const lastText = texts[texts.length - 1];
  if (!lastText) return;
  const note = document.createElement('div');
  if (holding) {
    note.className = 'still-working figure-notice figure-notice-' + holding.status;
    note.textContent = 'Not done yet: ' + (holding.text || '').replace(/^./, c => c.toLowerCase());
  } else {
    note.className = 'still-working';
    note.textContent = 'Still working — this isn’t the final answer yet.';
  }
  lastText.insertAdjacentElement('afterend', note);
}
