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

/** The panel block: access options, the user's own app, and the button. */
function signInBlockHtml(app) {
  const id = esc(app.id);
  const granted = new Set(Array.isArray(app.oauthOptions) ? app.oauthOptions : []);
  const options = (app.auth?.options || []).map(option => `
      <label class="cat-check"><input type="checkbox" data-signin-option="${esc(option.id)}"${granted.has(option.id) ? ' checked' : ''}/> ${esc(option.label)}</label>`).join('');
  const service = esc(signInService(app));
  const signedIn = app.signedIn ?? app.installed;
  const ownOpen = app.laxAppReady === false && !app.ownAppSaved ? ' open' : '';
  const always = app.auth?.withoutSignIn ? 'Signed in, your agent can also do what\'s marked "sign in for this" below.' : 'Always: what\'s described above.';
  return `<div class="cat-block">
      <h4>${signedIn ? 'Change access' : app.auth?.withoutSignIn ? 'Sign in for more' : 'Access'}</h4>
      <p>${always}${options ? ' You can also let your agent:' : ''}</p>
      ${options}
      ${signInOwnAppNote(app, service)}
      <details class="cat-own"${ownOpen}><summary>Use your own ${service} app</summary>
        <input class="field-input" data-signin-client-id placeholder="Client ID" autocomplete="off"/>
        ${app.auth?.clientSecret ? '<input class="field-input" data-signin-client-secret type="password" placeholder="Client secret" autocomplete="off"/>' : ''}
        <div class="field-hint">Leave ${app.auth?.clientSecret ? 'both' : 'it'} blank to keep using the one saved before.</div>
      </details>
      <div class="cat-actions"><button class="cat-btn primary" data-cat-id="${id}" onclick="startCatalogSignIn(this.dataset.catId)">${signedIn ? 'Sign in again' : 'Sign in with ' + service}</button></div>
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
  signInShow('busy', 'Starting the sign-in…');
  let started;
  try {
    started = await apiPost('/api/integrations/signin', { id, options, ...(clientId ? { clientId, clientSecret } : {}) });
  } catch (e) {
    signInShow('bad', 'Couldn\'t start the sign-in: ' + e.message);
    return;
  }
  if (!started || !started.authUrl) { signInShow('bad', (started && started.error) || 'Couldn\'t start the sign-in.'); return; }
  try { window.open(started.authUrl, '_blank', 'noopener'); } catch { /* the link below opens it */ }
  signInShow('busy', 'Approve in the browser tab that just opened, then come back here.', started.authUrl);
  watchSignIn(id);
}

/** Wait for the sign-in to finish, then show the app connected and test it. */
function watchSignIn(id) {
  clearTimeout(signInWatch);
  const until = Date.now() + SIGNIN_WAIT_MS;
  const tick = async () => {
    let state = null;
    try { state = await apiJson('/api/integrations/signin/status?id=' + encodeURIComponent(id)); } catch { /* try again next tick */ }
    if (state?.status === 'done') {
      await loadIntegrations();
      if (document.getElementById('cat-panel-scrim')?.dataset.catApp === id) testIntegration(id);
      return;
    }
    if (state?.status === 'failed') { signInShow('bad', 'The sign-in didn\'t finish: ' + (state.error || 'no reason given')); return; }
    if (Date.now() > until) { signInShow('bad', 'The sign-in timed out. Press Sign in again when you\'re ready.'); return; }
    signInWatch = setTimeout(tick, SIGNIN_POLL_MS);
  };
  signInWatch = setTimeout(tick, SIGNIN_POLL_MS);
}
