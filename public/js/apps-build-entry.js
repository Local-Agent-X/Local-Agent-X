// Apps-tab "build an app" entry points — split out of apps.js, the gallery
// itself. The dedicated Apps surface signals serious intent, so the
// primary action routes to the GUIDED /greenfield skill in a fresh chat
// (spec-first, asks questions, can go full-stack). ⚡ Quick is the escape hatch
// for an instant one-shot HTML app in the IDE. Slash expansion + the
// intent-classifier skip happen server-side. Both rely on globals: enterIdeView
// (apps.js) and newChat / sendMessage (chat layer).

// Which of the description was typed and which pasted (chat-input-history/own-words.js);
// null when all of it was typed.
function _descriptionPieces() {
  return window.laxOwnWords ? window.laxOwnWords.pieces('apps-chat-input') : null;
}

function sendAppsChatMessage() {
  const input = document.getElementById('apps-chat-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  const pieces = _descriptionPieces();
  input.value = '';
  if (typeof newChat === 'function') newChat();
  const msg = document.getElementById('msg-input');
  if (msg) {
    msg.value = '/greenfield ' + text;
    if (typeof sendMessage === 'function') sendMessage({ fromApp: true, ownerWords: true, typedParts: pieces || [text] });
  }
}

// Quick escape: an instant one-shot HTML app in the IDE — no questions asked.
function sendAppsChatQuick() {
  const input = document.getElementById('apps-chat-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  const pieces = _descriptionPieces();
  input.value = '';
  // An app id is ASCII, so of a description with letters or numerals of another
  // script it holds a part, or nothing, and two apps can share that part. The id
  // then ends in a fresh one: the app's chat and folder go by it, and the apps
  // list does not name a build that has no page yet. The whole description is
  // looked at, not only the start the id is cut from. Accented Latin does not count.
  const ascii = text.slice(0, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const partial = /(?=[\p{L}\p{N}])[^\p{Script=Latin}\p{Script=Common}]/u.test(text);
  // Lower-casing can lengthen a letter, so the part is cut again: an id holds 64 characters.
  const slug = ascii && !partial ? ascii : (ascii.slice(0, 40) || 'new-app') + '-' + uid();
  enterIdeView(slug, text.slice(0, 50), null, text, ...(pieces ? [pieces] : []));
}

window.sendAppsChatMessage = sendAppsChatMessage;
window.sendAppsChatQuick = sendAppsChatQuick;
