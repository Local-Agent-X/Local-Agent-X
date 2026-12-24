// IDE topbar ↺ Revert dropdown. Reads per-turn snapshots from the
// backend (~/.lax/app-snapshots/<appId>/) and restores the picked turn's
// files on click. The snapshot is taken automatically at the end of any
// turn that wrote/edited a file under workspace/apps/<appId>/.

function ideRevertMenuEl()  { return document.getElementById('ide-revert-menu'); }
function ideRevertBtnEl()   { return document.getElementById('ide-revert-btn'); }
function ideForwardBtnEl()  { return document.getElementById('ide-forward-btn'); }

// Cursor: the snapshot we're currently AT, or null = at the latest one.
// { appId, ts, newestTs }: newestTs is the newest snapshot there was when the
// user reverted. Restoring adds no snapshot, so one newer than newestTs is a
// build that landed since, and the cursor is dropped. Snapshots are told apart
// and ordered by ts: turn numbers restart with each message the user sends.
let _ideSnapshotCursor = null;
// Last seen items list — cached so Forward doesn't have to re-fetch.
let _ideSnapshotItems = [];

function _ideUpdateForwardBtn() {
  const btn = ideForwardBtnEl();
  if (!btn) return;
  if (_ideSnapshotCursor === null) btn.setAttribute('disabled', '');
  else btn.removeAttribute('disabled');
}

function _ideFmtAgo(ts) {
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' hr ago';
  const d = Math.floor(h / 24);
  return d + ' d ago';
}

function _ideRenderRevertMenu(items) {
  const menu = ideRevertMenuEl();
  if (!menu) return;
  if (!items || items.length === 0) {
    menu.innerHTML = '<div class="ide-revert-empty">No snapshots yet — edits in this IDE will appear here.</div>';
    return;
  }
  menu.innerHTML = items.map(s => {
    const filesPreview = (s.files || []).slice(0, 3).join(', ') + ((s.files || []).length > 3 ? ` +${s.files.length - 3}` : '');
    // These go into the handler's script, so they must be numbers.
    const turnIdx = Number(s.turnIdx);
    const ts = Number(s.ts);
    return `<div class="ide-revert-item" onclick="ideRevertSnapshot(${turnIdx}, ${ts})" title="Restore the files this turn touched">
      <div class="ide-revert-item-head">Turn ${turnIdx} <span class="ide-revert-ago">${_ideFmtAgo(ts)}</span></div>
      <div class="ide-revert-item-files">${filesPreview ? 'edited ' + esc(filesPreview) : 'no files recorded'}</div>
    </div>`;
  }).join('');
}

async function ideRefreshSnapshots() {
  if (typeof _ideAppId === 'undefined' || !_ideAppId) return;
  try {
    const r = await fetch(`${API}/api/apps/${_ideAppId}/snapshots`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
    });
    if (!r.ok) { _ideSnapshotItems = []; _ideRenderRevertMenu([]); return; }
    const items = await r.json();
    _ideSnapshotItems = Array.isArray(items) ? items : [];
    // If a new turn snapshot landed since the revert, the user has implicitly
    // accepted a new "latest" — clear the cursor so Forward goes back to
    // disabled. A cursor held for another app means nothing here either.
    if (_ideSnapshotCursor !== null && (_ideSnapshotCursor.appId !== _ideAppId
        || (_ideSnapshotItems.length > 0 && _ideSnapshotItems[0].ts > _ideSnapshotCursor.newestTs))) {
      _ideSnapshotCursor = null;
    }
    _ideUpdateForwardBtn();
    _ideRenderRevertMenu(_ideSnapshotItems);
  } catch {
    _ideSnapshotItems = [];
    _ideRenderRevertMenu([]);
  }
}

function ideToggleRevertMenu() {
  const menu = ideRevertMenuEl();
  if (!menu) return;
  const isOpen = menu.style.display !== 'none';
  if (isOpen) {
    menu.style.display = 'none';
    return;
  }
  // Refresh on open — cheap, always up to date with whatever the agent
  // just did. Avoids subscribing to a turn-completed event from this
  // file (the WS handler lives in apps-ide-ws.js and is already busy).
  menu.style.display = 'block';
  ideRefreshSnapshots();
}

async function ideRevertSnapshot(turnIdx, ts) {
  if (!confirm(`Restore app files to turn ${turnIdx}? Files edited in later turns will be overwritten with the snapshot.`)) return;
  const menu = ideRevertMenuEl();
  if (menu) menu.style.display = 'none';
  // Items are newest-first, and are the list this row was picked from.
  const newestTs = _ideSnapshotItems.length > 0 ? _ideSnapshotItems[0].ts : ts;
  await _ideDoRestore(turnIdx, ts, newestTs, /* statusVerb */ 'Reverted');
}

// Step forward toward the most recent snapshot. Disabled until a revert
// sets a cursor. At the newest snapshot, cursor clears so the button
// re-disables.
async function ideForwardSnapshot() {
  if (typeof _ideAppId === 'undefined' || !_ideAppId) return;
  if (_ideSnapshotCursor === null) return;
  // Make sure the cached list is fresh before deciding "next-newer".
  await ideRefreshSnapshots();
  if (_ideSnapshotItems.length === 0 || _ideSnapshotCursor === null) return;
  // The "next-newer" snapshot is the one with the smallest ts that's still
  // > cursor.
  let next = null;
  for (const s of _ideSnapshotItems) {
    if (s.ts > _ideSnapshotCursor.ts && (!next || s.ts < next.ts)) next = s;
  }
  if (!next) return;
  await _ideDoRestore(next.turnIdx, next.ts, _ideSnapshotCursor.newestTs, 'Forward to');
}

async function _ideDoRestore(turnIdx, ts, newestTs, statusVerb) {
  if (typeof _ideAppId === 'undefined' || !_ideAppId) return;
  const appId = _ideAppId;
  try {
    const r = await fetch(`${API}/api/apps/${appId}/revert`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AUTH_TOKEN}`,
      },
      body: JSON.stringify({ turnIdx, ts }),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok || out.ok === false) {
      alert('Restore failed: ' + (out.error || (out.errors && out.errors.join('; ')) || 'unknown error'));
      return;
    }
    // At the newest snapshot there is nothing to step forward to, so the
    // cursor clears and the button disables — we're "back at HEAD".
    _ideSnapshotCursor = ts < newestTs ? { appId, ts, newestTs } : null;
    _ideUpdateForwardBtn();
    if (typeof ideRefreshPreview === 'function') ideRefreshPreview();
    if (typeof ideLoadFiles === 'function') ideLoadFiles();
    if (typeof ideSetStatus === 'function') {
      const n = (out.restored || []).length;
      ideSetStatus('done', `${statusVerb} turn ${turnIdx} (${n} file${n === 1 ? '' : 's'})`);
    }
  } catch (e) {
    alert('Restore failed: ' + (e && e.message ? e.message : 'network error'));
  }
}

// Click-outside to close.
document.addEventListener('click', (e) => {
  const menu = ideRevertMenuEl();
  const btn  = ideRevertBtnEl();
  if (!menu || menu.style.display === 'none') return;
  if (e.target === btn || (btn && btn.contains(e.target))) return;
  if (menu.contains(e.target)) return;
  menu.style.display = 'none';
});

window.ideToggleRevertMenu = ideToggleRevertMenu;
window.ideRefreshSnapshots = ideRefreshSnapshots;
window.ideRevertSnapshot   = ideRevertSnapshot;
window.ideForwardSnapshot  = ideForwardSnapshot;
