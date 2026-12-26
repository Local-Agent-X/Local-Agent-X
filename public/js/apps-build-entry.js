// Apps-tab "build an app" entry points — split out of apps.js, the gallery
// itself. The dedicated Apps surface signals serious intent, so the
// primary action routes to the GUIDED /greenfield skill in a fresh chat
// (spec-first, asks questions, can go full-stack). ⚡ Quick is the escape hatch
// for an instant one-shot HTML app in the IDE. Slash expansion + the
// intent-classifier skip happen server-side. Both rely on globals: enterIdeView
// (apps.js) and newChat / sendMessage (chat layer).

function sendAppsChatMessage() {
  const input = document.getElementById('apps-chat-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  if (typeof newChat === 'function') newChat();
  const msg = document.getElementById('msg-input');
  if (msg) {
    msg.value = '/greenfield ' + text;
    if (typeof sendMessage === 'function') sendMessage({ fromApp: true, ownerWords: true });
  }
}

// Quick escape: an instant one-shot HTML app in the IDE — no questions asked.
function sendAppsChatQuick() {
  const input = document.getElementById('apps-chat-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  // An app id is ASCII, so a description in another script can leave nothing to
  // make one of. The id is then a fresh one: the app's chat and folder go by it,
  // and the apps list does not name a build that has no page yet.
  const slug = text.slice(0, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'new-app-' + uid();
  enterIdeView(slug, text.slice(0, 50), null, text);
}

window.sendAppsChatMessage = sendAppsChatMessage;
window.sendAppsChatQuick = sendAppsChatQuick;
