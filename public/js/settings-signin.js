// Signing in to a sign-in integration (Google, Microsoft) from its catalog panel: the
// access the user adds on top of the defaults, their own app if they use
// one, and "Sign in with …", which opens the service in the browser and
// waits for the loopback redirect to finish (integrations/oauth-signin.ts).

const SIGNIN_POLL_MS = 2000;
const SIGNIN_WAIT_MS = 10 * 60 * 1000;
let signInWatch = null;

function signInService(app) {
  return { google: 'Google', microsoft: 'Microsoft' }[app.auth?.client] || app.name;
}

/** Why the sign-in goes through the user's own app, when it must. */
function signInOwnAppNote(app, service) {
  if (app.laxAppReady !== false) return '';
  const text = !app.auth?.client
    ? (app.ownAppSaved ? `Signs in through the ${service} app you saved.` : `${service} signs in only through your own ${service} app (steps below).`)
    : `LAX's own ${service} app isn't set up yet, so for now sign in through your own (steps below).`;
  return `<p style="color:var(--muted);margin-top:8px">${text}</p>`;
}

/** Who is signed in, when the server says; more than one where the service takes it. */
function signInAccounts(app) {
  return Array.isArray(app.accounts) ? app.accounts : [];
}

/** The optional access any signed-in account has. */
function signInGranted(app) {
  return new Set([...(Array.isArray(app.oauthOptions) ? app.oauthOptions : []), ...signInAccounts(app).flatMap(account => account.options || [])]);
}

/** One row per account, each with its own Disconnect. */
function signInAccountsHtml(app) {
  const accounts = signInAccounts(app);
  if (!app.auth?.manyAccounts || accounts.length === 0) return '';
  const label = id => (app.auth.options || []).find(option => option.id === id)?.label;
  return `<div class="cat-block"><h4>Accounts</h4><div class="cat-list">${accounts.map(account => `
      <div class="cat-row" style="cursor:default">
        <span class="cat-row-body"><span class="cat-row-name">${esc(account.account || 'First account')}</span>
        <span class="cat-row-meta">${esc((account.options || []).map(label).filter(Boolean).join(' · ') || 'What\'s described above')}</span></span>
        <button type="button" class="cat-btn danger" data-cat-id="${esc(app.id)}" data-cat-account="${esc(account.key)}" data-cat-name="${esc(account.account || 'this account')}" onclick="disconnectAccount(this.dataset.catId, this.dataset.catAccount, this.dataset.catName)">Disconnect</button>
      </div>`).join('')}</div></div>`;
}

async function disconnectAccount(id, account, name) {
  if (!confirm(`Disconnect ${name}? Its sign-in is removed from this computer, and its mailbox here if it has one. The account itself is not touched.`)) return;
  const r = await apiPost('/api/integrations/uninstall', { id, account }).catch(e => ({ error: e.message }));
  if (r?.error) { signInShow('bad', r.error); return; }
  await loadIntegrations();
  window.laxMailboxes?.refresh();
}

/** The panel block: access options, the user's own app, and the button. */
function signInBlockHtml(app) {
  const id = esc(app.id);
  const signedIn = app.signedIn ?? app.installed;
  const granted = signInGranted(app);
  const options = (app.auth?.options || []).map(option => `
      <label class="cat-check"><input type="checkbox" data-signin-option="${esc(option.id)}"${granted.has(option.id) ? ' checked' : ''}/> ${esc(option.label)}</label>`).join('');
  const service = esc(signInService(app));
  const many = signedIn && app.auth?.manyAccounts;
  const ownOpen = app.laxAppReady === false && !app.ownAppSaved ? ' open' : '';
  const always = app.auth?.withoutSignIn ? 'Signed in, your agent can also do what\'s marked "sign in for this" below.' : 'Always: what\'s described above.';
  return `${signInAccountsHtml(app)}<div class="cat-block">
      <h4>${many ? 'Add an account, or change one\'s access' : signedIn ? 'Change access' : app.auth?.withoutSignIn ? 'Sign in for more' : 'Access'}</h4>
      <p>${always}${options ? ' You can also let your agent:' : ''}</p>
      ${options}
      ${signInOwnAppNote(app, service)}
      <details class="cat-own"${ownOpen}><summary>Use your own ${service} app</summary>
        <input class="field-input" data-signin-client-id placeholder="Client ID" autocomplete="off"/>
        ${app.auth?.clientSecret ? '<input class="field-input" data-signin-client-secret type="password" placeholder="Client secret" autocomplete="off"/>' : ''}
        <div class="field-hint">Leave ${app.auth?.clientSecret ? 'both' : 'it'} blank to keep using the one saved before.</div>
      </details>
      <div class="cat-actions"><button class="cat-btn primary" data-cat-id="${id}" onclick="startCatalogSignIn(this.dataset.catId)">${signedIn && !many ? 'Sign in again' : 'Sign in with ' + service}</button></div>
    </div>`;
}

function signInShow(state, text, link) {
  const box = document.getElementById('cat-result');
  if (!box) return;
  box.hidden = false;
  box.className = 'cat-result ' + state;
  box.textContent = text;
  if (link) {
    const a = document.createElement('a');
    a.href = link; a.target = '_blank'; a.rel = 'noopener'; a.className = 'cat-link'; a.textContent = ' Open it again';
    box.appendChild(a);
  }
}

async function startCatalogSignIn(id) {
  const panel = document.getElementById('cat-panel-scrim');
  if (!panel) return;
  const options = [...panel.querySelectorAll('[data-signin-option]:checked')].map(box => box.dataset.signinOption);
  const clientId = panel.querySelector('[data-signin-client-id]')?.value.trim() || '';
  const secretField = panel.querySelector('[data-signin-client-secret]');
  const clientSecret = secretField?.value.trim() || '';
  if (secretField && Boolean(clientId) !== Boolean(clientSecret)) { signInShow('bad', 'Paste both the client ID and the client secret of your own app.'); return; }
  await runSignIn({ id, options, ...(clientId ? { clientId, clientSecret } : {}) }, signInShow, async () => {
    await loadIntegrations();
    window.laxMailboxes?.refresh();
    if (document.getElementById('cat-panel-scrim')?.dataset.catApp === id) testIntegration(id);
  });
}

/** Start a sign-in, open the service in the browser and wait for it to finish.
 *  The app's panel and the chat's card (sign-in-card.js) both run this;
 *  `show(state, text, link)` puts its progress where the user is looking. */
async function runSignIn(request, show, done) {
  show('busy', 'Starting the sign-in…');
  let started;
  try {
    started = await apiPost('/api/integrations/signin', request);
  } catch (e) {
    show('bad', 'Couldn\'t start the sign-in: ' + e.message);
    return;
  }
  if (!started || !started.authUrl) { show('bad', (started && started.error) || 'Couldn\'t start the sign-in.'); return; }
  try { window.open(started.authUrl, '_blank', 'noopener'); } catch { /* the link below opens it */ }
  // The service can block the user's own app on its own page, which never
  // comes back here to say so: what to do about it is said up front.
  show('busy', 'Approve in the browser tab that just opened, then come back here.' + (started.note ? ' ' + started.note : ''), started.authUrl);
  watchSignIn(request.id, show, done);
}

/** Wait for the sign-in to finish, then hand who signed in to `done`. */
function watchSignIn(id, show, done) {
  clearTimeout(signInWatch);
  const until = Date.now() + SIGNIN_WAIT_MS;
  const tick = async () => {
    let state = null;
    try { state = await apiJson('/api/integrations/signin/status?id=' + encodeURIComponent(id)); } catch { /* try again next tick */ }
    if (state?.status === 'done') { await done(state.account || ''); return; }
    if (state?.status === 'failed') { show('bad', 'The sign-in didn\'t finish: ' + (state.error || 'no reason given')); return; }
    if (Date.now() > until) { show('bad', 'The sign-in timed out. Press Sign in again when you\'re ready.'); return; }
    signInWatch = setTimeout(tick, SIGNIN_POLL_MS);
  };
  signInWatch = setTimeout(tick, SIGNIN_POLL_MS);
}
