// Tools & Integrations as a catalog: a search, a filter, apps in sections, and
// a panel per app with what it does, how it connects, who can use it and its
// own Test. It only draws: settings-integrations.js loads the list and owns
// setup (the install form), Test and disconnect; settings-mcp.js (with its
// catalog, settings-mcp-catalog.js) and the plugin list keep drawing their own
// sections, which this filters.

const CAT_CATEGORIES = [
  ['communication', 'Communication'],
  ['work', 'Work & planning'],
  ['developer', 'Developer'],
  ['commerce', 'Commerce'],
  ['media', 'Media & social'],
];
const CAT_POPULAR = ['github', 'slack', 'notion', 'shopify', 'stripe', 'linear', 'email', 'discord'];
const CAT_READ_ONLY = new Set(['shopify', 'stripe']);

// Each app's own colour and mark on its tile: [background, mark, text colour].
const CAT_TILES = {
  github: ['#181717', 'G'], gitlab: ['#FC6D26', 'G'], linear: ['#5E6AD2', 'L'], atlassian: ['#0052CC', 'J'],
  sentry: ['#362D59', 'S'], vercel: ['#000000', '▲'], netlify: ['#00AD9F', 'N'], cloudflare: ['#F38020', 'C'],
  supabase: ['#3ECF8E', 'S', '#0b2e1f'], notion: ['#191919', 'N'], airtable: ['#18BFFF', 'A', '#0b2a3a'],
  todoist: ['#E44332', 'T'], trello: ['#0079BF', 'T'], asana: ['#F06A6A', 'A'], clickup: ['#7B68EE', 'C'],
  calendly: ['#006BFF', 'C'], slack: ['#4A154B', 'S'], discord: ['#5865F2', 'D'], email: ['#64748B', '@'],
  twilio: ['#F22F46', 'T'], resend: ['#000000', 'R'], sendgrid: ['#1A82E2', 'S'], postmark: ['#FFDE00', 'P', '#1a1a1a'],
  shopify: ['#5E8E3E', 'S'], stripe: ['#635BFF', 'S'], ebay: ['#E53238', 'e'], google: ['#FF0000', '▶'],
  spotify: ['#1DB954', 'S', '#0b2e18'], twitter: ['#000000', 'X'], facebook: ['#0866FF', 'f'], instagram: ['#E1306C', 'I'],
  'google-workspace': ['#4285F4', 'G'], 'microsoft-365': ['#0078D4', 'M'],
};
const CAT_CHECK = '<svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let catApps = [];
let catFilter = 'all';

function catCategory(app) {
  return (CAT_CATEGORIES.find(([key]) => key === app.category) || [null, 'Custom'])[1];
}

function catMeta(app) {
  return catCategory(app) + ' · ' + (app.builtin ? 'Built in' : 'Added by you');
}

function catTile(app, large) {
  const tile = CAT_TILES[app.id];
  const style = tile ? `background:${tile[0]};color:${tile[2] || '#fff'}` : 'background:var(--surface-2);color:var(--text)';
  const mark = tile ? tile[1] : (String(app.name || '?').trim().charAt(0).toUpperCase() || '?');
  return `<span class="cat-tile${large ? ' lg' : ''}" style="${style}" aria-hidden="true">${esc(mark)}</span>`;
}

function catState(app) {
  if (app.installed) return { cls: 'on', text: 'Connected' };
  if (catSignInOnly(app)) return { cls: 'off', text: 'Sign in' };
  return { cls: 'off', text: 'Set up' };
}

/** A sign-in app with nothing that works before the sign-in (Google): its
 *  sign-in is its setup. One that works without (Spotify's search, X's
 *  reads) is set up like any other, and signs in for the rest. */
function catSignInOnly(app) {
  return app.auth?.type === 'oauth' && !app.auth.withoutSignIn;
}

function catRow(app) {
  const state = catState(app);
  return `<button type="button" class="cat-row" data-cat-app="${esc(app.id)}" onclick="openCatalogApp(this.dataset.catApp)">
      ${catTile(app)}
      <span class="cat-row-body">
        <span class="cat-row-name">${esc(app.name)}</span>
        <span class="cat-row-desc">${esc(app.description)}</span>
        <span class="cat-row-meta">${esc(catMeta(app))}</span>
      </span>
      <span class="cat-state ${state.cls}">${state.cls === 'on' ? CAT_CHECK : ''}${esc(state.text)}</span>
    </button>`;
}

function catSection(title, apps, note) {
  if (apps.length === 0) return '';
  return `<section class="cat-section" aria-label="${esc(title)}">
      <div class="cat-section-head"><div><h3>${esc(title)}</h3>${note ? `<p>${esc(note)}</p>` : ''}</div><span class="cat-count">${apps.length}</span></div>
      <div class="cat-grid">${apps.map(catRow).join('')}</div>
    </section>`;
}

/** Called by loadIntegrations() with the list from /api/integrations. */
function renderIntegrationCatalog(list) {
  catApps = list;
  drawCatalog();
  // An open panel shows the fresh state (after setup or disconnect).
  const open = document.getElementById('cat-panel-scrim')?.dataset.catApp;
  if (open) openCatalogApp(open);
}

function catAppsHtml(query) {
  const matches = app => [app.name, app.description, catCategory(app), app.id].join(' ').toLowerCase().includes(query);
  if (query) {
    const hits = catApps.filter(matches);
    return catSection('Results', hits) || `<div class="cat-empty">No app matches “${esc(query)}”. Try another word, or add your own below.</div>`;
  }
  const connected = catApps.filter(app => app.installed);
  if (catFilter === 'connected') {
    return catSection('Connected', connected, 'Ready for your agent') || '<div class="cat-empty">Nothing connected yet. Pick an app under All and set it up.</div>';
  }
  const byId = id => catApps.find(app => app.id === id);
  return catSection('Connected', connected, 'Ready for your agent')
    + catSection('Popular', CAT_POPULAR.map(byId).filter(Boolean))
    + CAT_CATEGORIES.map(([key, label]) => catSection(label, catApps.filter(app => app.builtin && app.category === key))).join('')
    + catSection('Added by you', catApps.filter(app => !app.builtin));
}

function drawCatalog() {
  const el = document.getElementById('integrations-list');
  if (!el) return;
  const query = (document.getElementById('cat-search')?.value || '').trim().toLowerCase();
  const showApps = ['all', 'apps', 'connected'].includes(catFilter);
  el.hidden = !showApps;
  el.innerHTML = showApps ? catAppsHtml(query) : '';
  // MCP servers, plugins and "add your own": shown by the filter, their rows by the search.
  for (const section of document.querySelectorAll('#stab-integrations [data-cat-kind]')) {
    const kind = section.dataset.catKind;
    section.hidden = !(catFilter === 'all' || catFilter === kind || (catFilter === 'connected' && kind !== 'custom') || (catFilter === 'apps' && kind === 'custom'));
    for (const row of section.querySelectorAll('[data-cat-list] > *')) {
      row.hidden = !!query && !row.textContent.toLowerCase().includes(query);
    }
    // What can still be added (the MCP catalog): not under Connected, and not when the search matches none of it.
    for (const group of section.querySelectorAll('[data-cat-addable]')) {
      group.hidden = catFilter === 'connected' || (!!query && ![...group.querySelectorAll('[data-cat-list] > *')].some(row => !row.hidden));
    }
  }
  for (const chip of document.querySelectorAll('[data-cat-filter]')) {
    chip.classList.toggle('active', chip.dataset.catFilter === catFilter);
    chip.setAttribute('aria-pressed', String(chip.dataset.catFilter === catFilter));
  }
}

function setCatalogFilter(filter) {
  catFilter = filter;
  drawCatalog();
}

/** The address an app lives at, with the user's own part filled in. */
function catHost(app) {
  const base = app.site && app.siteValue ? app.baseUrl.split('{{' + app.site.name + '}}').join(app.siteValue) : app.baseUrl;
  try { return base ? new URL(base).host : ''; } catch { return ''; }
}

function catConnects(app) {
  const lines = [];
  const auth = app.auth || {};
  const host = catHost(app);
  if (app.transport && app.transport !== 'http') lines.push('Uses your mailbox: its server settings and an app password.');
  else if (auth.type === 'oauth') {
    const before = auth.withoutSignIn;
    if (before?.type === 'client_credentials') lines.push('Without signing in, uses your app\'s client ID and secret: LAX trades them for a short-lived token and renews it itself.');
    if (before?.type === 'pasted') lines.push('Without signing in, uses a token you paste' + (host ? `, sent only to ${host}.` : '.'));
    const signedIn = app.signedIn ?? app.installed;
    const who = signInAccounts(app).map(account => account.account).filter(Boolean).join(', ') || app.oauthAccount;
    lines.push(signedIn ? `Signed in${who ? ' as ' + who : ''}. LAX keeps the sign-in and renews it itself.`
      : (before ? 'Sign in for the rest: you' : 'You') + ' sign in at the service and approve what your agent may do. LAX keeps the sign-in and renews it itself.');
  }
  else if (auth.type === 'client_credentials') lines.push('Uses your app\'s client ID and secret. LAX trades them for a short-lived token and renews it itself.');
  else if (auth.type === 'basic') lines.push('Uses your sign-in and an API token, sent together the way the service expects.');
  else lines.push('Uses a key or token you paste' + (host && !app.site ? `, sent only to ${host}.` : '.'));
  if (app.site) lines.push(app.siteValue ? `At your address: ${host}.` : 'Asks for your own address during setup.');
  lines.push('Keys stay in your encrypted local vault; the agent never sees them.');
  if (CAT_READ_ONLY.has(app.id)) lines.push('Read-only by default: the setup steps create a key that can read and not change anything.');
  return lines.map(line => `<p>${esc(line)}</p>`).join('');
}

function catCan(app) {
  const endpoints = Array.isArray(app.endpoints) ? app.endpoints : [];
  if (endpoints.length === 0) return '';
  // Needs a sign-in LAX can't do yet, or access the user didn't add at sign-in.
  const granted = signInGranted(app);
  const signedIn = app.signedIn ?? app.installed;
  const why = e => (e.authScope === 'user' && app.authType !== 'oauth2') ? 'needs sign-in'
    : (e.authScope === 'user' && app.auth?.type === 'oauth' && !signedIn) ? 'sign in for this'
    : (e.scopeOption && !granted.has(e.scopeOption)) ? 'add it at sign-in' : '';
  const later = endpoints.filter(e => why(e));
  const now = endpoints.filter(e => !later.includes(e));
  // The name only: an endpoint's description is written for the agent (a
  // sample query, a body shape), so it is the hover text, not the line.
  const item = (e, cls) => `<li${cls ? ` class="${cls}"` : ''} title="${esc(e.description)}">${esc(e.name)}${cls ? ` <span>· ${esc(why(e))}</span>` : ''}</li>`;
  return `<div class="cat-block"><h4>What your agent can do</h4><ul class="cat-can">${now.map(e => item(e)).join('')}${later.map(e => item(e, 'later')).join('')}</ul>${catCanNotes(later.map(why))}</div>`;
}

/** What the marks on greyed-out actions mean, for the marks shown. */
function catCanNotes(reasons) {
  const note = text => `<p style="margin-top:8px;font-size:.76rem;color:var(--muted)">${text}</p>`;
  return (reasons.includes('needs sign-in') ? note('"Needs sign-in": you have to sign in to the service for these, which LAX can\'t do yet.') : '')
    + (reasons.includes('sign in for this') ? note('"Sign in for this": sign in below, and these work too.') : '')
    + (reasons.includes('add it at sign-in') ? note('"Add it at sign-in": tick it under Access, then sign in again.') : '');
}

function catActions(app) {
  const id = esc(app.id);
  const remove = app.builtin ? '' : `<button class="cat-btn danger" data-cat-id="${id}" onclick="deleteIntegration(this.dataset.catId)">Remove</button>`;
  if (app.installed) {
    return `<button class="cat-btn primary" data-cat-id="${id}" onclick="testIntegration(this.dataset.catId)">Test connection</button>
      <button class="cat-btn danger" data-cat-id="${id}" onclick="uninstallIntegration(this.dataset.catId)">Disconnect</button>${remove}`;
  }
  // A sign-in app's button sits with its access choices (settings-signin.js).
  if (catSignInOnly(app)) return remove;
  return `<button class="cat-btn primary" data-cat-id="${id}" onclick="showInstallModal(this.dataset.catId)">Set up</button>${remove}`;
}

function openCatalogApp(id) {
  const app = catApps.find(item => item.id === id);
  if (!app) return;
  document.getElementById('cat-panel-scrim')?.remove();
  const docs = /^https:\/\//i.test(app.docsUrl || '') ? `<div class="cat-block"><a class="cat-link" href="${esc(app.docsUrl)}" target="_blank" rel="noopener">API documentation ↗</a></div>` : '';
  document.body.insertAdjacentHTML('beforeend', `
    <div id="cat-panel-scrim" class="cat-scrim cat" data-cat-app="${esc(app.id)}" onclick="if(event.target===this)closeCatalogApp()">
      <aside class="cat-panel" role="dialog" aria-modal="true" aria-labelledby="cat-panel-title" tabindex="-1">
        <div class="cat-panel-head">${catTile(app, true)}
          <div><h2 id="cat-panel-title">${esc(app.name)}</h2><div class="cat-panel-by">${esc(catMeta(app))} · ${esc(catState(app).text)}</div></div>
          <button class="cat-close" onclick="closeCatalogApp()" aria-label="Close">&times;</button>
        </div>
        ${catActions(app).trim() ? `<div class="cat-actions">${catActions(app)}</div>` : ''}
        <div id="cat-result" class="cat-result" role="status" aria-live="polite" hidden></div>
        <div class="cat-block"><p>${esc(app.description)}</p></div>
        <div class="cat-block"><h4>How it connects</h4>${catConnects(app)}</div>
        ${app.auth?.type === 'oauth' ? signInBlockHtml(app) : ''}
        ${catCan(app)}
        ${app.installed ? '<div class="cat-block"><h4>Who can use it</h4><p id="cat-agents" style="color:var(--muted)">Checking your agents…</p></div>' : ''}
        ${app.authInstructions ? `<details class="cat-block"${app.installed ? '' : ' open'}><summary>How to set it up</summary><div class="cat-steps">${esc(app.authInstructions)}</div></details>` : ''}
        ${docs}
      </aside>
    </div>`);
  document.querySelector('#cat-panel-scrim .cat-panel')?.focus();
  document.addEventListener('keydown', catPanelKey);
  if (app.installed) catLoadAgents(app.id);
}

function closeCatalogApp() {
  document.getElementById('cat-panel-scrim')?.remove();
  document.removeEventListener('keydown', catPanelKey);
}

function catPanelKey(event) {
  // The setup form opens over the panel; Escape closes that first.
  if (event.key === 'Escape' && !document.getElementById('install-modal')) closeCatalogApp();
}

/** Which personal agents have this app switched on; the main chat always can. */
async function catLoadAgents(id) {
  let text = 'Your main chat can use it.';
  try {
    const data = await apiJson('/api/personal-agents');
    const names = (Array.isArray(data?.agents) ? data.agents : [])
      .filter(agent => (agent.personal?.connectors || []).includes('integration:' + id))
      .map(agent => agent.name);
    text += names.length ? ` So can ${names.join(', ')}.` : ' No personal agent has it switched on; you can turn it on in an agent\'s settings.';
  } catch { /* the list is a nicety: the main-chat line still holds */ }
  const el = document.getElementById('cat-agents');
  if (el && document.getElementById('cat-panel-scrim')?.dataset.catApp === id) { el.textContent = text; el.style.color = ''; }
}
