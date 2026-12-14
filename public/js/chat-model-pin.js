// ── Chat: each chat's own model ──
//
// The model picker sets the model of the chat on screen, not every chat's
// (ADR 0007 §8, src/session/model-pin.ts). /api/providers?session=<id> answers
// with that chat's model as `current` (`pinned: true`) and the default a chat
// with none runs on as `default`; POST /api/providers/session-model sets it.
// The Settings page's model picker still sets the default
// (/api/providers/switch).
//
// The provider list is cached for the chat it was fetched for
// (_providersCacheSession, chat-status-bar.js); opening another chat refetches.
//
// External deps: apiFetch (shared.js); _providersCache, _providersCacheTime,
// _providersCacheSession, refreshProviderPicker (chat-status-bar.js).

/** The id of the chat on screen, or '' when none is open. */
function laxChatId() {
  try { return (window.activeChat && window.activeChat.id) || ''; } catch { return ''; }
}

/** /api/providers for the chat on screen. */
function laxProvidersUrl() {
  const id = laxChatId();
  return '/api/providers' + (id ? '?session=' + encodeURIComponent(id) : '');
}

let _laxPinRefetching = false;
/** The cached provider list, refetched in the background when it was fetched
 *  for another chat (the user opened a different one). */
function laxProvidersForChat(cache) {
  if (cache && _providersCacheSession !== laxChatId() && !_laxPinRefetching) {
    _laxPinRefetching = true;
    Promise.resolve(refreshProviderPicker()).finally(() => { _laxPinRefetching = false; });
  }
  return cache;
}

/** The thinking depth the chat on screen runs at. */
function laxChatEffort() {
  const cur = _providersCache && _providersCacheSession === laxChatId() ? _providersCache.current : null;
  if (cur && cur.effort) return cur.effort;
  try { return JSON.parse(localStorage.getItem('lax_settings') || '{}').reasoningEffort || 'medium'; } catch { return 'medium'; }
}

/** Set the chat on screen's model. Returns false when no chat is open, so the
 *  caller sets the default instead. */
async function laxSetChatModel(providerId, model, effort) {
  const sessionId = laxChatId();
  if (!sessionId) return false;
  const body = { sessionId, provider: providerId, model: model || '' };
  if (effort) body.effort = effort;
  const res = await apiFetch('/api/providers/session-model', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res && !res.ok) throw new Error('session-model ' + res.status);
  _providersCacheTime = 0;
  return true;
}

/** Another tab (or the phone) changed a chat's model: redraw if it is this one. */
function laxOnSessionModelChanged(change) {
  // A tiled chat's pane shows its model (chat-tiles.js).
  try { if (change && window.laxChatTiles) window.laxChatTiles.onModelChanged(change.sessionId); } catch {}
  if (!change || change.sessionId !== laxChatId()) return;
  _providersCacheTime = 0;
  try { refreshProviderPicker(); } catch {}
}

// ── Private chat ──
// A private chat sends nothing to a cloud AI model, ever: its turns, its
// workers and builds, and the side work on them run on a model on this
// machine or stop and say why. Web search and the other tools still work.
// One way: a chat that is private stays private (src/session/private-session.ts).

/** The status bar's privacy chips: where the data lives, then the open
 *  chat's private state (or the button that makes it private). */
function laxPrivacyChips(data) {
  const local = '<span class="status-item" title="All data stays on your machine. API calls go to your selected provider." style="cursor:help"><span class="status-icon">&#128274;</span> Local</span>';
  return local + laxPrivateChatChip(data);
}

/** The private-chat chip: the state when private, else the button that
 *  makes the chat on screen private. Empty with no chat open. */
function laxPrivateChatChip(data) {
  if (!laxChatId() || !data) return '';
  if (data.privateSession) {
    return '<span class="status-item" title="Private chat: nothing in it is sent to a cloud AI model. Web search and the other tools still work." style="cursor:help"><span class="status-icon">&#128737;</span> Private chat</span>';
  }
  return '<button type="button" class="status-item" onclick="laxMakeChatPrivate()" style="font:inherit;cursor:pointer;background:none;border:none" title="Keep this chat off cloud AI models for good">Make private</button>';
}

async function laxMakeChatPrivate() {
  const sessionId = laxChatId();
  if (!sessionId) return;
  const ok = window.confirm('Make this chat private?\n\nNothing in it will be sent to a cloud AI model, ever: it runs on a model on this machine, or stops and says why. Web search and the other tools still work.\n\nThis cannot be undone for this chat.');
  if (!ok) return;
  const res = await apiFetch('/api/providers/session-private', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  if (res && !res.ok) { window.alert('Could not make the chat private (' + res.status + ').'); return; }
  _providersCacheTime = 0;
  try { refreshProviderPicker(); } catch {}
}
window.laxMakeChatPrivate = laxMakeChatPrivate;
