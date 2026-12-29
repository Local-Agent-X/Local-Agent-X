// ── Chat: a message the app sent, drawn small ──
//
// The app starts a turn by sending the chat a message: a collab's brief for a
// step, or every model's report (src/agency/collab-messages.ts); "background
// work you started has ended, tell the user" (src/ops/op-report-wake.ts); "the
// human check is done, carry on" (src/tools/browser-tools/human-check-handoff.ts).
// Those are saved as the chat's "user" rows, because that is how a turn starts,
// but the user did not type them, and some are tens of thousands of characters
// long. Only collab messages were recognised, so the others showed as if the
// user had typed the app's instructions (2026-11-22). Any message whose first
// line says the app sent it is drawn as a note now, a kind not named below as
// "A note from the app".
//
// Such a row is drawn as one line saying what it is ("Collab finished: the
// models' reports and the app's record of their claims"), labelled App, with
// the whole text one click away.
//
// One kind is not drawn at all: a build decision the engine posts to the chat
// that leads a build (src/auto-build/advisor/lead-decisions.ts). The owner
// follows the build through what the lead says about it, not the evidence the
// engine hands the lead, and a build posts dozens (2026-11-25).
//
// summaryOf is plain text in, text out, so the tile grid's live views use it
// too (chat-tiles.js). The phone has the same rule (agentxos-mobile
// app/src/chat/appMessageText.ts).

var laxAppMessage = (function () {
  /** What an app-sent message is, in a line; null for anything the user typed. */
  function summaryOf(text) {
    if (typeof text !== 'string' || text.charAt(0) !== '(') return null;
    var first = text.split('\n')[0];
    if (first.indexOf('not typed by the user') === -1) return null;
    if (first.indexOf('(Collab finished') === 0) return 'Collab finished: the models’ reports and the app’s record of their claims';
    var step = /^\(Collab, ([^.]+)\./.exec(first);
    if (step) return 'Collab: the brief for ' + step[1];
    if (first.indexOf('background work you started has ended') !== -1) return 'Background work ended: the app asked the agent to report';
    if (first.indexOf('the human check on ') !== -1) return 'Human check done: the app told the agent';
    if (first.indexOf('the user typed /approve') !== -1) return 'Approved: the app told the agent to retry';
    if (first.indexOf('(Mockup edited by hand') === 0) return mockupSummary(text);
    return 'A note from the app';
  }

  /** The user's hand edits to a mockup (src/app-runtime/mockup-edits.ts): how many, and their notes in full. */
  function mockupSummary(text) {
    var count = /Save and send: (\d+ edits?|no edits)/.exec(text);
    var notes = /\n\nMy notes:\n([\s\S]*?)(?:\n\n|$)/.exec(text);
    return 'Mockup saved and sent' + (count ? ', ' + count[1] : '') + (notes ? '. My notes: ' + notes[1].split('\n').join(' ') : '');
  }

  /** Whether an app-sent message is not drawn at all. */
  function hidden(text) {
    if (typeof text !== 'string' || text.charAt(0) !== '(') return false;
    var first = text.split('\n')[0];
    return first.indexOf('not typed by the user') !== -1 && first.indexOf('a build decision is waiting') !== -1;
  }

  /** Turn the user row `node` (from addMessageEl) into the small app row. */
  function apply(node, text, summary) {
    var body = node && node.querySelector ? node.querySelector('.msg-body') : null;
    if (!body) return node;
    node.classList.add('app-message');
    node.setAttribute('aria-label', 'Message sent by the app');
    var label = node.querySelector('.msg-label');
    if (label) label.textContent = 'App';
    var details = document.createElement('details');
    var line = document.createElement('summary');
    line.textContent = summary;
    var whole = document.createElement('div');
    whole.className = 'app-message-text';
    whole.textContent = text;
    details.appendChild(line);
    details.appendChild(whole);
    body.textContent = '';
    body.appendChild(details);
    return node;
  }

  return { summaryOf: summaryOf, hidden: hidden, apply: apply };
})();
