// ── Settings: MCP Servers — adding a remote server by its address ──
//
// "Remote (URL)" beside "Command" in the add form: a name, an https address,
// the transport (auto, Streamable HTTP or SSE) and optional headers. A
// header's value is always a vault secret, written into mcp.json as
// `${secret:NAME}` behind an optional scheme word: one picked from the vault,
// or one created here. A picked or created secret is approved for the
// server's address, the user's own choice in Settings. The route reads the
// entry (src/mcp-client/remote-config.ts) and refuses what it cannot use, so
// the vault is written only after it accepted the add: a refused add leaves
// no secret or approval behind. A server the user adds here is trusted on add.

const MCP_COMMAND_FIELDS = ['mcp-new-command', 'mcp-new-args', 'mcp-new-execution', 'mcp-new-env', 'mcp-new-manifest'];
const MCP_HEADER_SCHEMES = ['Bearer', '', 'Token', 'Basic'];
/** An HTTP field name (RFC 9110 token), as the route checks it. */
const MCP_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MCP_SECRET_NAME_RE = /^[A-Z0-9_]{1,64}$/;
const MCP_MODE_HINTS = {
  command: 'Runs a program on this computer, guarded or trusted.',
  remote: 'Connects to a server at an https address. A header carries a secret from your vault, never a pasted token.',
};
let mcpAddMode = 'command';

function currentMcpAddMode() { return mcpAddMode; }

/** The Command / Remote (URL) switch and the remote fields, added to the form once. */
function mountMcpAddModes() {
  const host = document.getElementById('mcp-catalog');
  if (!host || host.dataset.modes) return;
  host.dataset.modes = '1';
  host.className = 'mcp-modes';
  host.removeAttribute('style');
  host.innerHTML = `<div class="cat-chips" role="group" aria-label="How the server connects">
      <button type="button" class="cat-chip" data-mcp-mode="command" onclick="setMcpAddMode('command')">Command</button>
      <button type="button" class="cat-chip" data-mcp-mode="remote" onclick="setMcpAddMode('remote')">Remote (URL)</button>
    </div><p id="mcp-mode-hint" class="field-hint"></p>`;
  document.getElementById('mcp-new-name')?.closest('.field')?.insertAdjacentHTML('afterend', `<div id="mcp-remote-fields" hidden>
      <div class="field"><label class="field-label" for="mcp-new-url">Address (https)</label>
        <input class="field-input" id="mcp-new-url" type="url" inputmode="url" placeholder="https://mcp.example.com/mcp" autocomplete="off" spellcheck="false"/></div>
      <div class="field"><label class="field-label" for="mcp-new-transport">Transport</label>
        <select class="field-select" id="mcp-new-transport">
          <option value="auto">Auto: Streamable HTTP, then SSE</option>
          <option value="streamable-http">Streamable HTTP</option>
          <option value="sse">SSE (older servers)</option>
        </select></div>
      <div class="field"><label class="field-label">Headers (optional)</label>
        <div id="mcp-new-headers"></div>
        <button type="button" class="cat-btn" onclick="addMcpHeaderRow()">Add a header</button>
        <div class="field-hint">Each value is a secret from your vault, sent as \${secret:NAME}. Picking or creating one approves it for this server's address.</div></div>
      <div class="field"><label class="field-label" for="mcp-new-client-id">OAuth client ID (optional)</label>
        <input class="field-input" id="mcp-new-client-id" placeholder="Only if the server's sign-in asks for one" autocomplete="off" spellcheck="false"/>
        <input class="field-input" id="mcp-new-client-secret" type="password" placeholder="Client secret, if the app you registered has one" autocomplete="off"/>
        <div class="field-hint">Most servers register Local Agent X on their own when you sign in. One that doesn't needs an app you register with it; register the redirect address http://127.0.0.1/callback (Local Agent X picks the port at sign-in, which OAuth requires such servers to allow). The secret is saved in your vault.</div></div>
    </div>`);
  setMcpAddMode('command');
}

function setMcpAddMode(mode) {
  mcpAddMode = mode === 'remote' ? 'remote' : 'command';
  for (const id of MCP_COMMAND_FIELDS) {
    const field = document.getElementById(id)?.closest('.field');
    if (field) field.hidden = mcpAddMode === 'remote';
  }
  const remote = document.getElementById('mcp-remote-fields');
  if (remote) remote.hidden = mcpAddMode !== 'remote';
  for (const chip of document.querySelectorAll('[data-mcp-mode]')) {
    chip.classList.toggle('active', chip.dataset.mcpMode === mcpAddMode);
    chip.setAttribute('aria-pressed', String(chip.dataset.mcpMode === mcpAddMode));
  }
  const hint = document.getElementById('mcp-mode-hint');
  if (hint) hint.textContent = MCP_MODE_HINTS[mcpAddMode];
  if (mcpAddMode === 'remote' && savedMcpSecretNames() === null) loadMcpVaultNames();
}

async function addMcpHeaderRow() {
  const list = document.getElementById('mcp-new-headers');
  if (!list) return;
  const names = savedMcpSecretNames() || await loadMcpVaultNames() || [];
  list.insertAdjacentHTML('beforeend', `<div class="mcp-header-row" data-mcp-header>
      <input class="field-input" data-h-name value="Authorization" aria-label="Header name" autocomplete="off" spellcheck="false"/>
      <select class="field-select" data-h-scheme aria-label="Before the secret">${MCP_HEADER_SCHEMES.map(s => `<option value="${s}">${s || '(nothing)'}</option>`).join('')}</select>
      <select class="field-select" data-h-secret aria-label="Secret" onchange="mcpHeaderSecretPicked(this)">
        <option value="">Choose a saved secret</option>${names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}<option value="__new">New secret…</option>
      </select>
      <span class="mcp-header-new" data-h-new hidden>
        <input class="field-input" data-h-new-name placeholder="NEW_SECRET_NAME" aria-label="New secret's name" autocomplete="off" spellcheck="false"/>
        <input class="field-input" type="password" data-h-new-value placeholder="Paste its value" aria-label="New secret's value" autocomplete="off"/>
      </span>
      <button type="button" class="cat-btn danger" aria-label="Remove this header" onclick="this.closest('[data-mcp-header]').remove()">Remove</button>
    </div>`);
}

function mcpHeaderSecretPicked(select) {
  const fresh = select.closest('[data-mcp-header]')?.querySelector('[data-h-new]');
  if (fresh) fresh.hidden = select.value !== '__new';
}

/**
 * The headers as `${secret:}` references, the secrets to create and the saved
 * ones to approve; or why not. `saved`: the vault's names just read, or null
 * when it could not be read, and then no secret is created, since one of the
 * same name would be replaced. Refused before anything is posted: a header
 * named twice (one would overwrite the other, its secret approved for
 * nothing), a new secret named twice (the second write would replace the
 * first) and a new secret under a name Local Agent X keeps for its own
 * sign-ins, which the vault refuses (the picker never lists one).
 */
function readMcpHeaderRows(saved) {
  const headers = {}; const create = []; const approve = [];
  const named = new Set();
  for (const row of document.querySelectorAll('#mcp-new-headers [data-mcp-header]')) {
    const header = row.querySelector('[data-h-name]').value.trim();
    if (!header) continue;
    if (!MCP_HEADER_NAME_RE.test(header)) return { error: `"${header}" is not a header name.` };
    if (named.has(header.toLowerCase())) return { error: `The ${header} header is given twice. Keep one.` };
    named.add(header.toLowerCase());
    let secret = row.querySelector('[data-h-secret]').value;
    if (!secret) return { error: `Choose a secret for the ${header} header.` };
    if (secret === '__new') {
      secret = row.querySelector('[data-h-new-name]').value.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      const value = row.querySelector('[data-h-new-value]').value.trim();
      if (!MCP_SECRET_NAME_RE.test(secret) || !value) return { error: `Give the ${header} header's new secret a name and a value.` };
      if (isMcpAppHeldName(secret)) return { error: `${secret} is a name Local Agent X keeps for its own sign-ins: give the ${header} header's new secret another name.` };
      if (!saved) return { error: 'Your vault could not be read, so a new secret might replace a saved one of the same name. Try again.' };
      if (saved.includes(secret)) return { error: `A secret named ${secret} is already saved: pick it from the list, or give the new one another name.` };
      if (create.some(s => s.name === secret)) return { error: `Two new secrets are named ${secret}. Give each its own name.` };
      create.push({ name: secret, value });
    } else approve.push(secret);
    const scheme = row.querySelector('[data-h-scheme]').value;
    headers[header] = (MCP_HEADER_SCHEMES.includes(scheme) && scheme ? scheme + ' ' : '') + '${secret:' + secret + '}';
  }
  return { headers, create, approve };
}

/**
 * The vault entry a typed OAuth client secret is saved under, named after
 * the server (mcp.json holds only the name, as auth.clientSecretRef), or why
 * not: the vault could not be read, or the name is taken, and saving would
 * replace a secret already there.
 */
function mcpClientSecretEntry(server, value, saved, creating) {
  if (!value) return {};
  const name = ('MCP_' + server.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_CLIENT_SECRET').slice(0, 64);
  if (!saved) return { error: 'Your vault could not be read, so the client secret might replace a saved one. Try again.' };
  if (saved.includes(name) || creating.some(s => s.name === name)) return { error: `A secret named ${name} is already saved. Remove it in Settings → Secrets, or give this server another name.` };
  return { create: { name, value } };
}

/**
 * Why the route would refuse this address, or ''. Like the route
 * (remote-config.ts): https, or plain http only to this computer, and no user
 * name or password in it.
 */
function mcpRemoteUrlProblem(text) {
  let url;
  try { url = new URL(text); } catch { return 'Give the full address, e.g. https://mcp.example.com/mcp'; }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return 'The address must start with https://';
  if (url.username || url.password) return 'The address must not carry a user name or password. Send a credential in a header, as a saved secret.';
  return '';
}

async function addRemoteMcpServer() {
  const name = document.getElementById('mcp-new-name')?.value?.trim();
  const url = document.getElementById('mcp-new-url')?.value?.trim() || '';
  const transport = document.getElementById('mcp-new-transport')?.value || 'auto';
  if (!name || !url) { alert('Server Name and Address are required.'); return; }
  if (mcpServerNameTaken(name)) { alert(`A server named "${name}" is already added. Give this one another name.`); return; }
  const bad = mcpRemoteUrlProblem(url);
  if (bad) { alert(bad); return; }
  // The route stores an address only as it is read; the user reads that form before it is sent.
  const read = new URL(url).href;
  if (read !== url) {
    document.getElementById('mcp-new-url').value = read;
    alert(`The address reads as ${read}. Check it, then press Add again.`);
    return;
  }
  const hasHeaders = !!document.querySelector('#mcp-new-headers [data-mcp-header]');
  const clientId = document.getElementById('mcp-new-client-id')?.value?.trim() || '';
  const clientSecret = document.getElementById('mcp-new-client-secret')?.value?.trim() || '';
  if (clientSecret && !clientId) { alert('A client secret goes with a client ID: give the ID too.'); return; }
  const saved = hasHeaders || clientSecret ? await loadMcpVaultNames() : [];
  const rows = readMcpHeaderRows(saved);
  if (rows.error) { alert(rows.error); return; }
  const client = mcpClientSecretEntry(name, clientSecret, saved, rows.create);
  if (client.error) { alert(client.error); return; }
  if (client.create) rows.create.push(client.create);
  const auth = clientId ? { type: 'oauth', clientId, ...(client.create ? { clientSecretRef: client.create.name } : {}) } : null;
  const body = { name, url, transport, ...(Object.keys(rows.headers).length ? { headers: rows.headers } : {}), ...(auth ? { auth } : {}) };
  let r;
  try { r = await apiPost('/api/mcp/servers', body); } catch (e) { r = { error: e.message }; }
  if (!r || r.error) { alert('Failed to add server: ' + ((r && r.error) || 'no reason given')); return; }
  // Accepted: now the secrets its headers name are saved and approved for its address.
  const failed = await writeMcpSecretsAfterAdd(name, [
    ...rows.create.map(s => ({ secret: s.name, path: '/api/secrets', body: { name: s.name, value: s.value, url } })),
    ...rows.approve.map(secret => ({ secret, path: '/api/secrets/' + encodeURIComponent(secret) + '/approve-origin', body: { origin: url } })),
  ]);
  if (failed) alert(`Added ${name}, but ${failed} Set it from the server's row.`);
  for (const id of ['mcp-new-name', 'mcp-new-url', 'mcp-new-client-id', 'mcp-new-client-secret']) { const e = document.getElementById(id); if (e) e.value = ''; }
  const headers = document.getElementById('mcp-new-headers');
  if (headers) headers.innerHTML = '';
  loadMcpServers();
}
