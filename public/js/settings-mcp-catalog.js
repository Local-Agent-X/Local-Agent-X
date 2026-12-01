// ── Settings: MCP Servers — the catalog ──
//
// The MCP servers LAX knows by name (GET /api/mcp/catalog, from
// src/mcp-client/catalog.ts), drawn as catalog rows under the servers already
// added. One click adds one: the page sends only its catalogId, so the
// server's address, sign-in and token header come from the catalog, never
// from text written here. A token entry saves the token into the vault once
// the route has accepted the add, so a refused add leaves nothing in the
// vault; mcp.json holds `${secret:NAME}`, never the token. An OAuth entry
// offers Sign in as soon as it is added (settings-mcp-signin.js). Under strict
// web access a row names the hosts the user must allow; none is allowed for
// them. A local entry is added guarded, so where this computer cannot guard a
// server its Add is off and the row says why.

let mcpCatalog = { entries: [], hostsToAllow: {} };
let mcpCatalogServers = [];
/** True when this computer cannot run a local server guarded (GET /api/mcp/servers' `execution`). */
let mcpLocalAddBlocked = false;
/** The entry whose token field is open, and the line shown under one entry after an action. */
let mcpCatalogTokenOpen = null;
let mcpCatalogNote = null;
/** Names of the secrets in the vault, for "already saved" and the header picker; null when not known. */
let mcpVaultNames = null;

/**
 * The shapes of the names Local Agent X keeps for its own sign-ins (an MCP
 * server's), as GET /api/secrets sends them from their one owner
 * (isAppHeldSecretName in src/secrets.ts). Never a header's secret.
 */
let mcpAppHeldShapes = [];

/** The vault's secret names as last loaded, or null when not known (settings-mcp-remote.js reads them here). */
function savedMcpSecretNames() { return mcpVaultNames; }

/** Whether a vault name (already in the vault's upper-case form) is one the app keeps for itself. */
function isMcpAppHeldName(name) { return mcpAppHeldShapes.some(shape => shape.test(name)); }

/**
 * Reads the vault's secret names afresh, or null when the vault could not be
 * read. Whether a secret is saved decides between creating one and replacing
 * one, so an unread vault is never taken for an empty one. The app's own
 * entries are left out: no header may name one.
 */
async function loadMcpVaultNames() {
  try {
    const r = await apiFetch('/api/secrets');
    const list = await r.json();
    if (r.ok) mcpAppHeldShapes = JSON.parse(r.headers.get('X-Lax-Secrets-App-Held-Shapes') || '[]').map(source => new RegExp(source));
    mcpVaultNames = r.ok && Array.isArray(list) ? list.map(s => s && s.name).filter(name => name && !isMcpAppHeldName(name)) : null;
  } catch { mcpVaultNames = null; }
  return mcpVaultNames;
}

/** Whether an added server already has this name, as last listed. */
function mcpServerNameTaken(name) { return mcpCatalogServers.some(s => s.name === name); }

/** Called by loadMcpServers() with the servers it just listed and what this computer can run. */
async function renderMcpCatalogEntries(servers, execution) {
  mcpCatalogServers = servers || [];
  mcpLocalAddBlocked = !!execution && execution.sandboxSupported === false;
  try {
    const data = await apiJson('/api/mcp/catalog');
    if (data && Array.isArray(data.entries)) mcpCatalog = { entries: data.entries, hostsToAllow: data.hostsToAllow || {} };
  } catch { /* keep the last list */ }
  drawMcpCatalogEntries();
}

/** The catalog block, placed under the server list the first time. */
function mcpCatalogGrid() {
  let grid = document.getElementById('mcp-catalog-grid');
  if (grid) return grid;
  const list = document.getElementById('mcp-servers-list');
  if (!list) return null;
  list.insertAdjacentHTML('afterend', `<div id="mcp-catalog-entries" class="mcp-catalog" data-cat-addable>
      <div class="mcp-catalog-head">Add from the catalog <span>Servers run by the service itself, at the address its own docs give.</span></div>
      <div id="mcp-catalog-grid" class="cat-grid" data-cat-list></div>
    </div>`);
  return document.getElementById('mcp-catalog-grid');
}

/** How an entry signs in: its OAuth, a token in the vault, or nothing. */
function mcpEntrySignIn(entry) {
  if (entry.kind === 'remote' && entry.auth === 'oauth') return { kind: 'oauth', label: 'Sign in' };
  const secret = mcpEntrySecret(entry);
  return secret ? { kind: 'token', label: 'Token', secret } : { kind: 'none', label: 'No sign-in' };
}

function mcpEntrySecret(entry) {
  if (entry.kind === 'remote') return entry.auth && typeof entry.auth === 'object' ? entry.auth.secret : '';
  return (entry.requiredSecrets || [])[0] || '';
}

/** The added server that is this entry: the same address, or for a local entry the same name. */
function mcpEntryServer(entry) {
  return mcpCatalogServers.find(s => entry.kind === 'remote' ? s.kind === 'remote' && s.url === entry.url : s.name === entry.id);
}

function mcpEntryAction(entry, server) {
  const id = esc(entry.id);
  if (!server) {
    const off = entry.kind !== 'remote' && mcpLocalAddBlocked ? ' disabled' : '';
    return `<button type="button" class="cat-btn primary mcp-entry-btn" data-mcp-entry="${id}"${off} onclick="addMcpCatalogEntry(this.dataset.mcpEntry)">Add</button>`;
  }
  const signIn = server.kind === 'remote' && server.authState === 'needs-sign-in' && !server.disabled
    ? `<button type="button" class="cat-btn primary mcp-entry-btn" data-mcp-server="${esc(server.name)}" onclick="signInMcpServer(this.dataset.mcpServer)">Sign in</button>`
    : '';
  return `<span class="cat-state on">${typeof CAT_CHECK === 'string' ? CAT_CHECK : ''}Added</span>${signIn}`;
}

function mcpEntryStrictNote(entry) {
  const hosts = mcpCatalog.hostsToAllow[entry.id];
  if (!Array.isArray(hosts) || hosts.length === 0) return '';
  return `<span class="mcp-entry-note">Web access is strict. Allow ${hosts.map(h => `<strong>${esc(h)}</strong>`).join(', ')} in
      <a href="#" class="cat-link" onclick="openMcpWebAccess();return false">Settings → Security → Web access</a> for it to connect.</span>`;
}

/** Why a local entry cannot be added here: the catalog adds it guarded, and this computer cannot guard it. */
function mcpEntryBlockedNote(entry) {
  if (entry.kind === 'remote' || !mcpLocalAddBlocked) return '';
  return `<span class="mcp-entry-note">This computer cannot run a server guarded, and the catalog adds this one guarded.
      To use it, review its code, then add it by hand under Command as trusted.</span>`;
}

function mcpEntryTokenForm(entry, secret) {
  const saved = (mcpVaultNames || []).includes(secret);
  const where = entry.kind === 'remote' ? `Sent only to ${esc(entry.hosts[0])} as <code>${esc(entry.auth.header)}: ${esc(entry.auth.scheme)} \${secret:${esc(secret)}}</code>` : 'Given to the server on this computer as <code>${secret:' + esc(secret) + '}</code>';
  return `<span class="mcp-entry-token">
      <label class="field-label" for="mcp-entry-token-value">Token, saved in your vault as ${esc(secret)}</label>
      <input type="password" class="field-input" id="mcp-entry-token-value" data-mcp-token-for="${esc(entry.id)}" autocomplete="off" placeholder="${saved ? 'Leave empty to use the saved one' : 'Paste the token'}"/>
      <span class="field-hint">${where}. mcp.json keeps the reference, never the token.${saved ? ` A ${esc(secret)} is already saved.` : ''}</span>
      <span class="mcp-entry-btns">
        <button type="button" class="cat-btn primary" data-mcp-entry="${esc(entry.id)}" onclick="saveMcpCatalogToken(this.dataset.mcpEntry)">Save and add</button>
        <button type="button" class="cat-btn" onclick="closeMcpCatalogToken()">Cancel</button>
      </span>
    </span>`;
}

function mcpEntryRow(entry) {
  const signIn = mcpEntrySignIn(entry);
  const server = mcpEntryServer(entry);
  const by = entry.tier === 'official' ? 'Run by the service' : 'Runs on this computer · archived upstream';
  const docs = /^https:\/\//i.test(entry.docsUrl || '') ? ` · <a class="cat-link" href="${esc(entry.docsUrl)}" target="_blank" rel="noopener">Docs ↗</a>` : '';
  const note = mcpCatalogNote && mcpCatalogNote.id === entry.id
    ? `<span class="mcp-entry-result${mcpCatalogNote.bad ? ' bad' : ''}" role="status">${esc(mcpCatalogNote.text)}</span>` : '';
  const tile = typeof catTile === 'function' ? catTile({ id: entry.id, name: entry.label }) : '';
  return `<div class="cat-row mcp-entry" data-mcp-entry-row="${esc(entry.id)}">
      ${tile}
      <span class="cat-row-body">
        <span class="cat-row-name">${esc(entry.label)}</span>
        <span class="cat-row-desc" title="${esc(entry.description)}">${esc(entry.description)}</span>
        <span class="cat-row-meta"><span class="mcp-signin-kind" data-signin-kind="${signIn.kind}">${esc(signIn.label)}</span> · ${esc(by)}${docs}</span>
        ${server ? '' : mcpEntryStrictNote(entry) + mcpEntryBlockedNote(entry)}
        ${!server && mcpCatalogTokenOpen === entry.id && signIn.secret ? mcpEntryTokenForm(entry, signIn.secret) : ''}
        ${note}
      </span>
      <span class="mcp-entry-act">${mcpEntryAction(entry, server)}</span>
    </div>`;
}

function drawMcpCatalogEntries() {
  const grid = mcpCatalogGrid();
  if (!grid) return;
  // The services' own servers first, then the archived ones that run here.
  const entries = mcpCatalog.entries.filter(e => e.tier === 'official').concat(mcpCatalog.entries.filter(e => e.tier !== 'official'));
  // A redraw (another tab's add, a sign-in finishing) keeps a token being typed.
  const typing = document.getElementById('mcp-entry-token-value');
  const kept = typing && typing.value ? { id: typing.dataset.mcpTokenFor, value: typing.value, focused: document.activeElement === typing } : null;
  grid.innerHTML = entries.map(mcpEntryRow).join('');
  const field = kept && document.getElementById('mcp-entry-token-value');
  if (field && field.dataset.mcpTokenFor === kept.id) {
    field.value = kept.value;
    if (kept.focused) field.focus();
  }
  // The search box filters these rows like the rest of the page.
  if (typeof drawCatalog === 'function' && document.getElementById('cat-search')?.value) drawCatalog();
}

function closeMcpCatalogToken() {
  mcpCatalogTokenOpen = null;
  drawMcpCatalogEntries();
}

/** A name no added server has: the entry's id, else the id with a number. */
function mcpFreeServerName(id) {
  const taken = new Set(mcpCatalogServers.map(s => s.name));
  let name = id;
  for (let n = 2; taken.has(name); n++) name = `${id}-${n}`;
  return name;
}

async function addMcpCatalogEntry(id) {
  const entry = mcpCatalog.entries.find(e => e.id === id);
  if (!entry || (entry.kind !== 'remote' && mcpLocalAddBlocked)) return;
  mcpCatalogNote = null;
  if (mcpEntrySignIn(entry).kind === 'token') {
    mcpCatalogTokenOpen = id;
    await loadMcpVaultNames();
    drawMcpCatalogEntries();
    document.getElementById('mcp-entry-token-value')?.focus();
    return;
  }
  await postMcpCatalogAdd(entry);
}

/**
 * Adds the entry, then, only once the route has accepted it, makes the vault
 * writes its sign-in needs (`writes`, see writeMcpSecretsAfterAdd). A refused
 * add writes nothing.
 */
async function postMcpCatalogAdd(entry, writes = []) {
  const name = mcpFreeServerName(entry.id);
  let r;
  try { r = await apiPost('/api/mcp/servers', { name, catalogId: entry.id }); } catch (e) { r = { error: e.message }; }
  if (!r || r.error) {
    mcpCatalogNote = { id: entry.id, text: 'Not added: ' + ((r && r.error) || 'no reason given'), bad: true };
    drawMcpCatalogEntries();
    return false;
  }
  mcpCatalogTokenOpen = null;
  const failed = await writeMcpSecretsAfterAdd(name, writes);
  mcpCatalogNote = failed
    ? { id: entry.id, text: `Added as ${name}, but ${failed} Set it from the server's row.`, bad: true }
    : { id: entry.id, text: mcpEntrySignIn(entry).kind === 'oauth' ? `Added as ${name}. Press Sign in to finish.` : `Added as ${name}.` };
  await loadMcpServers();
  return true;
}

/**
 * The vault writes an added server's headers or env need ({ secret, path,
 * body }: a secret saved, or a saved one approved for its address), made in
 * order once the route accepted the add, then a reload of that server so it
 * connects with them. Returns '' or a sentence saying which write failed.
 * settings-mcp-remote.js uses it too.
 */
async function writeMcpSecretsAfterAdd(serverName, writes) {
  if (writes.length === 0) return '';
  for (const w of writes) {
    let r;
    try { r = await apiPost(w.path, w.body); } catch (e) { r = { error: e.message }; }
    if (!r || r.error) return `${w.secret} was not saved or approved for it: ${(r && r.error) || 'no reason given'}.`;
  }
  try { await apiPost('/api/mcp/servers/toggle', { name: serverName, disabled: false }); } catch { /* its row shows how it stands */ }
  return '';
}

/** Adds the entry, then saves the token (or keeps the saved one) and lets it go to the entry's address. */
async function saveMcpCatalogToken(id) {
  const entry = mcpCatalog.entries.find(e => e.id === id);
  const secret = entry && mcpEntrySecret(entry);
  if (!secret) return;
  const value = (document.getElementById('mcp-entry-token-value')?.value || '').trim();
  const fail = text => { mcpCatalogNote = { id, text, bad: true }; drawMcpCatalogEntries(); };
  // Read afresh: a save under a name already in the vault replaces that secret.
  const names = await loadMcpVaultNames();
  if (!names) { fail(`Your vault could not be read, so it is not known whether ${secret} is already saved. Try again.`); return; }
  const saved = names.includes(secret);
  if (!value && !saved) { fail('Paste the token first.'); return; }
  if (value && saved && !confirm(`Replace the saved ${secret}? Anything else that uses it will use the new token.`)) return;
  const remote = entry.kind === 'remote';
  const writes = [];
  // A new secret gets the entry's label and address; a replaced one keeps its own, and where it is approved to go.
  if (value) writes.push({ secret, path: '/api/secrets', body: saved ? { name: secret, value } : { name: secret, value, service: entry.label, ...(remote ? { url: entry.url } : {}) } });
  // A secret saved for another site goes to this address only once approved for it.
  if (remote && saved) writes.push({ secret, path: '/api/secrets/' + encodeURIComponent(secret) + '/approve-origin', body: { origin: entry.url } });
  await postMcpCatalogAdd(entry, writes);
}

/** Settings → Security, at the web-access mode. */
function openMcpWebAccess() {
  if (typeof switchTab === 'function') switchTab('security');
  document.getElementById('cfg-egress-mode')?.scrollIntoView({ block: 'center' });
}
