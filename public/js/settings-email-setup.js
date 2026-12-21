// ── Settings: Email setup form ──
//
// The Email card's Set up. The generic credential form (settings-integrations.js)
// showed Email's nine raw values, each SMTP one labelled "leave blank if you fill
// in IMAP_PASS instead", and asked for the same app password twice; a user could
// not tell which fields read-only Gmail needed (2026-12-19 report). This form asks
// what the user actually decides: read and send, or read only; which provider;
// the address; one password. The provider fills in the servers, which stay
// editable under "Server settings".
//
// It submits through the same POST /api/integrations/install as every
// integration, with the same credential names, and `readOnly` for the read-only
// choice (the route then removes any sending settings). After saving it checks
// the login and shows the answer in the form, so a refused password is fixed
// here instead of found later.
//
// External deps: apiPost, esc (shared-api.js), loadIntegrations (settings-integrations.js)

const EMAIL_PROVIDERS = {
  gmail: { label: 'Gmail', smtp: ['smtp.gmail.com', '587'], imap: ['imap.gmail.com', '993'],
    help: 'Use a 16-letter <b>app password</b>, not your regular Google password. Turn on 2-Step Verification first, then make one at <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener">myaccount.google.com/apppasswords</a> while signed in to this same account.' },
  outlook: { label: 'Outlook / Hotmail', smtp: ['smtp-mail.outlook.com', '587'], imap: ['outlook.office365.com', '993'],
    help: 'Use an app password from your Microsoft account\'s security settings if the account has two-step verification on.' },
  yahoo: { label: 'Yahoo', smtp: ['smtp.mail.yahoo.com', '465'], imap: ['imap.mail.yahoo.com', '993'],
    help: 'Use an app password made under Account Security → Generate app password.' },
  icloud: { label: 'iCloud', smtp: ['smtp.mail.me.com', '587'], imap: ['imap.mail.me.com', '993'],
    help: 'Use an app-specific password from account.apple.com → Sign-In and Security.' },
  other: { label: 'Other provider', smtp: ['', '587'], imap: ['', '993'],
    help: 'Fill in your provider\'s servers below. Many providers need an app password rather than your regular password.' },
};

/** The provider a saved host belongs to, so a returning user sees theirs. */
function emailProviderOf(host) {
  const h = String(host || '').toLowerCase();
  return Object.keys(EMAIL_PROVIDERS).find((id) => id !== 'other' && (EMAIL_PROVIDERS[id].smtp[0] === h || EMAIL_PROVIDERS[id].imap[0] === h)) || (h ? 'other' : 'gmail');
}

function emailField(label, attr, value, placeholder, type) {
  return `<label style="display:block;margin-bottom:12px"><span style="font-size:.75rem;color:var(--muted);display:block;margin-bottom:4px">${esc(label)}</span>
    <input class="field-input" ${attr} type="${type || 'text'}" value="${esc(value || '')}" placeholder="${esc(placeholder || '')}" autocomplete="off" style="width:100%"/></label>`;
}

/** Draw the form. `config` is GET /api/integrations/email: savedCredentials
 *  names the passwords in the vault, currentSettings the non-secret ones. */
function showEmailSetupModal(config) {
  document.getElementById('install-modal')?.remove();
  const cur = config.currentSettings || {};
  const saved = Array.isArray(config.savedCredentials) ? config.savedCredentials : [];
  const readOnly = !!cur.IMAP_HOST && !cur.SMTP_HOST;
  const provider = emailProviderOf(cur.SMTP_HOST || cur.IMAP_HOST);
  const address = cur.SMTP_USER || cur.IMAP_USER || '';
  const options = Object.entries(EMAIL_PROVIDERS).map(([id, p]) => `<option value="${id}"${id === provider ? ' selected' : ''}>${esc(p.label)}</option>`).join('');
  const radio = (value, title, note, checked) => `<label style="display:flex;gap:8px;align-items:flex-start;padding:10px;border:1px solid var(--border);border-radius:8px;cursor:pointer;flex:1">
      <input type="radio" name="email-mode" value="${value}"${checked ? ' checked' : ''} style="margin-top:3px"/>
      <span><span style="font-weight:600;color:var(--text);display:block">${title}</span><span style="font-size:.72rem;color:var(--muted)">${note}</span></span></label>`;
  document.body.insertAdjacentHTML('beforeend', `
    <div id="install-modal" data-email-setup class="window-overlay" style="background:rgba(0,0,0,.55);display:flex;z-index:9999" onclick="if(event.target===this)this.remove()">
      <div role="dialog" aria-label="Set up email" style="background:var(--bg);border:1px solid var(--border);border-radius:12px;width:min(560px,100%);max-height:100%;display:flex;flex-direction:column;overflow:hidden">
        <div style="padding:20px 24px 12px;border-bottom:1px solid var(--border)">
          <div style="font-size:1.1rem;font-weight:600;color:var(--text)">${esc(config.icon || '')} Set up email</div>
          <div style="font-size:.75rem;color:var(--muted);margin-top:2px">Connect one mailbox. Your password goes straight to the encrypted vault.</div>
        </div>
        <div style="padding:16px 24px;overflow-y:auto;flex:1;min-height:0">
          <div style="display:flex;gap:8px;margin-bottom:16px">
            ${radio('send', 'Read and send', 'Read, organize and send mail', !readOnly)}
            ${radio('read', 'Read only', 'Read and organize mail, never send', readOnly)}
          </div>
          <label style="display:block;margin-bottom:12px"><span style="font-size:.75rem;color:var(--muted);display:block;margin-bottom:4px">Email provider</span>
            <select class="field-input" data-email-provider style="width:100%">${options}</select></label>
          ${emailField('Email address', 'data-email-address', address, 'you@gmail.com', 'email')}
          ${emailField('App password', 'data-email-password', '', saved.length > 0 ? 'Saved in your vault. Leave blank to keep it.' : 'The 16-letter app password', 'password')}
          <div data-email-help style="font-size:.72rem;color:var(--muted);line-height:1.6;margin:-4px 0 14px"></div>
          <details data-email-servers${provider === 'other' ? ' open' : ''} style="margin-bottom:8px">
            <summary style="cursor:pointer;font-size:.75rem;color:var(--accent)">Server settings</summary>
            <div style="padding-top:10px">
              <div data-email-smtp style="display:grid;grid-template-columns:1fr 90px;gap:0 8px">
                ${emailField('Sending server (SMTP)', 'data-email-smtp-host', cur.SMTP_HOST || EMAIL_PROVIDERS[provider].smtp[0], 'smtp.example.com')}
                ${emailField('Port', 'data-email-smtp-port', cur.SMTP_PORT || EMAIL_PROVIDERS[provider].smtp[1], '587')}
              </div>
              <div style="display:grid;grid-template-columns:1fr 90px;gap:0 8px">
                ${emailField('Reading server (IMAP)', 'data-email-imap-host', cur.IMAP_HOST || EMAIL_PROVIDERS[provider].imap[0], 'imap.example.com')}
                ${emailField('Port', 'data-email-imap-port', cur.IMAP_PORT || EMAIL_PROVIDERS[provider].imap[1], '993')}
              </div>
            </div>
          </details>
          <div data-install-error role="alert" style="display:none;font-size:.75rem;line-height:1.6;padding:10px;border-radius:8px;margin-top:8px"></div>
        </div>
        <div style="padding:12px 24px;border-top:1px solid var(--border);display:flex;gap:8px;justify-content:flex-end;background:var(--bg)">
          <button class="action-btn secondary" onclick="document.getElementById('install-modal').remove()">Cancel</button>
          <button class="action-btn primary" data-email-save onclick="saveEmailSetup()">Save and test</button>
        </div>
      </div>
    </div>`);
  const modal = document.getElementById('install-modal');
  modal.dataset.saved = saved.join(',');
  modal.querySelector('[data-email-provider]').addEventListener('change', (e) => applyEmailProvider(modal, e.target.value));
  modal.querySelectorAll('input[name="email-mode"]').forEach((r) => r.addEventListener('change', () => showEmailMode(modal)));
  showEmailMode(modal);
  showEmailHelp(modal, provider);
  modal.querySelector('[data-email-address]')?.focus();
}

function applyEmailProvider(modal, id) {
  const p = EMAIL_PROVIDERS[id] || EMAIL_PROVIDERS.other;
  const set = (attr, value) => { const input = modal.querySelector('[' + attr + ']'); if (input) input.value = value; };
  set('data-email-smtp-host', p.smtp[0]); set('data-email-smtp-port', p.smtp[1]);
  set('data-email-imap-host', p.imap[0]); set('data-email-imap-port', p.imap[1]);
  if (id === 'other') modal.querySelector('[data-email-servers]').open = true;
  showEmailHelp(modal, id);
}

function showEmailHelp(modal, id) {
  const box = modal.querySelector('[data-email-help]');
  box.innerHTML = (EMAIL_PROVIDERS[id] || EMAIL_PROVIDERS.other).help;
  box.querySelectorAll('a').forEach((a) => { a.style.color = 'var(--accent)'; });
}

function emailMode(modal) {
  return modal.querySelector('input[name="email-mode"]:checked')?.value === 'read' ? 'read' : 'send';
}

function showEmailMode(modal) {
  modal.querySelector('[data-email-smtp]').style.display = emailMode(modal) === 'read' ? 'none' : 'grid';
}

function showEmailResult(modal, state, html) {
  const box = modal.querySelector('[data-install-error]');
  box.style.display = 'block';
  box.style.color = state === 'bad' ? 'var(--danger)' : 'var(--text)';
  box.style.background = state === 'bad' ? 'color-mix(in srgb, var(--danger) 8%, transparent)' : 'var(--bg2)';
  box.innerHTML = html;
  box.querySelectorAll('a').forEach((a) => { a.style.color = 'inherit'; a.style.textDecoration = 'underline'; });
  box.scrollIntoView?.({ block: 'nearest' });
}

/** The install request the form says, or why it cannot be sent yet. */
function emailSetupRequest(modal) {
  const val = (attr) => (modal.querySelector('[' + attr + ']')?.value || '').trim();
  const mode = emailMode(modal);
  const saved = (modal.dataset.saved || '').split(',').filter(Boolean);
  const address = val('data-email-address');
  const password = val('data-email-password').replace(/\s+/g, '');
  if (!address.includes('@')) return { error: 'Enter your full email address.' };
  if (!val('data-email-imap-host') || (mode === 'send' && !val('data-email-smtp-host'))) return { error: 'Fill in the server settings for your provider.' };
  const needs = mode === 'send' ? ['SMTP_PASS', 'IMAP_PASS'] : ['IMAP_PASS'];
  if (!password && !needs.every((name) => saved.includes(name))) return { error: 'Enter the app password.' };
  const values = { IMAP_HOST: val('data-email-imap-host'), IMAP_PORT: val('data-email-imap-port') || '993', IMAP_USER: address };
  if (password) values.IMAP_PASS = password;
  if (mode === 'send') {
    Object.assign(values, { SMTP_HOST: val('data-email-smtp-host'), SMTP_PORT: val('data-email-smtp-port') || '587', SMTP_USER: address, SMTP_FROM: address });
    if (password) values.SMTP_PASS = password;
  }
  return { body: { id: 'email', secretValues: values, ...(mode === 'read' ? { readOnly: true } : {}) } };
}

async function saveEmailSetup() {
  const modal = document.getElementById('install-modal');
  if (!modal) return;
  const request = emailSetupRequest(modal);
  if (request.error) { showEmailResult(modal, 'bad', esc(request.error)); return; }
  const button = modal.querySelector('[data-email-save]');
  button.disabled = true;
  try {
    const saved = await apiPost('/api/integrations/install', request.body);
    if (!saved || saved.error) { showEmailResult(modal, 'bad', esc(saved?.error || 'Could not save.')); return; }
    showEmailResult(modal, 'busy', 'Saved. Checking the login…');
    const test = await apiPost('/api/integrations/test', { id: 'email' });
    if (typeof loadIntegrations === 'function') loadIntegrations();
    if (test && test.ok) {
      showEmailResult(modal, 'ok', '✓ Connected: ' + esc(test.statusText || 'the server accepted the login') + '.');
      button.textContent = 'Done';
      button.onclick = () => modal.remove();
      return;
    }
    showEmailResult(modal, 'bad', 'Saved, but the login did not work yet: ' + esc(test?.reason || test?.error || 'no answer').replace(/(https:\/\/myaccount\.google\.com\/apppasswords)/, '<a href="$1" target="_blank" rel="noopener">$1</a>') + '<br>Fix the password or settings above and press Save and test again.');
  } catch (e) {
    showEmailResult(modal, 'bad', 'Could not save: ' + esc(e.message));
  } finally {
    button.disabled = false;
  }
}
