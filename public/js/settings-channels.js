// ── Settings: Communication, as a list of channels ──
//
// One row per chat app the user can reach their agent from, in the catalog's
// look (catalog.css): the app's tile, what state it is in, and a side panel
// with its controls. The controls themselves are drawn and kept current by
// their owners, settings-whatsapp.js and settings-bot-channels.js, into
// #chan-stash; opening a channel moves its body into the panel and closing
// puts it back, so a status poll updates the same elements either way. The
// owners report each status here through laxChannels.update(id, view).

const CHANNELS = [
  { id: 'whatsapp', name: 'WhatsApp', tile: ['#25D366', 'W', '#0b2e18'], blurb: 'Link your phone with a QR code' },
  { id: 'telegram', name: 'Telegram', tile: ['#229ED9', 'T'], blurb: 'Message your own bot' },
  { id: 'discord', name: 'Discord', tile: ['#5865F2', 'D'], blurb: 'Direct-message your own bot' },
  { id: 'slack', name: 'Slack', tile: ['#4A154B', 'S'], blurb: 'Direct-message your own app' },
];
const CHAN_CHECK = '<svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** The last view each owner reported: { tone, label, detail }. tone is one of
 *  on, warn, bad, busy, off, setup. */
const chanViews = {};

function chanEsc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function chanTile(c, large) {
  const [bg, mark, fg] = c.tile;
  return `<span class="cat-tile${large ? ' lg' : ''}" style="background:${bg};color:${fg || '#fff'}" aria-hidden="true">${mark}</span>`;
}

function chanView(c) {
  return chanViews[c.id] || { tone: 'busy', label: 'Checking…', detail: '' };
}

function chanStateHtml(view) {
  return `<span class="cat-state chan-${view.tone}">${view.tone === 'on' ? CHAN_CHECK : ''}${chanEsc(view.label)}</span>`;
}

function chanRow(c) {
  const view = chanView(c);
  return `<button type="button" class="cat-row" data-chan="${c.id}" onclick="openChannel(this.dataset.chan)">
      ${chanTile(c)}
      <span class="cat-row-body">
        <span class="cat-row-name">${chanEsc(c.name)}</span>
        <span class="cat-row-desc">${chanEsc(view.detail || c.blurb)}</span>
      </span>
      ${chanStateHtml(view)}
    </button>`;
}

function drawChannels() {
  const list = document.getElementById('chan-list');
  if (list) list.innerHTML = CHANNELS.map(chanRow).join('');
}

/** An owner reports a channel's status: repaint its row and, if open, its panel head. */
function updateChannel(id, view) {
  chanViews[id] = view;
  const c = CHANNELS.find((x) => x.id === id);
  const row = document.querySelector(`#chan-list [data-chan="${id}"]`);
  if (c && row) row.outerHTML = chanRow(c);
  const scrim = document.getElementById('chan-panel-scrim');
  if (c && scrim?.dataset.chan === id) {
    const state = document.getElementById('chan-panel-state');
    if (state) state.innerHTML = chanStateHtml(view) + (view.detail ? `<span>${chanEsc(view.detail)}</span>` : '');
  }
}

function openChannel(id) {
  const c = CHANNELS.find((x) => x.id === id);
  const body = document.getElementById('chan-body-' + id);
  if (!c || !body) return;
  closeChannel();
  document.body.insertAdjacentHTML('beforeend', `
    <div id="chan-panel-scrim" class="cat-scrim cat" data-chan="${id}" onclick="if(event.target===this)closeChannel()">
      <aside class="cat-panel" role="dialog" aria-modal="true" aria-labelledby="chan-panel-title" tabindex="-1">
        <div class="cat-panel-head">${chanTile(c, true)}
          <div><h2 id="chan-panel-title">${chanEsc(c.name)}</h2><div id="chan-panel-state" class="chan-panel-state"></div></div>
          <button class="cat-close" onclick="closeChannel()" aria-label="Close">&times;</button>
        </div>
        <div id="chan-panel-body"></div>
      </aside>
    </div>`);
  document.getElementById('chan-panel-body').appendChild(body);
  // Setup steps start open until the channel works, then fold away.
  const steps = body.querySelector('[data-chan-steps]');
  if (steps) steps.open = chanView(c).tone !== 'on';
  updateChannel(id, chanView(c));
  document.querySelector('#chan-panel-scrim .cat-panel')?.focus();
  document.addEventListener('keydown', chanPanelKey);
}

function closeChannel() {
  const scrim = document.getElementById('chan-panel-scrim');
  if (!scrim) return;
  const body = document.getElementById('chan-body-' + scrim.dataset.chan);
  if (body) document.getElementById('chan-stash')?.appendChild(body);
  scrim.remove();
  document.removeEventListener('keydown', chanPanelKey);
}

function chanPanelKey(event) {
  if (event.key === 'Escape') closeChannel();
}

window.laxChannels = { init: drawChannels, update: updateChannel, open: openChannel, close: closeChannel };
