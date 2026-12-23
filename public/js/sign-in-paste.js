// ── Signing in to ChatGPT when Agent X runs on another computer ──
//
// OpenAI sends the browser back to http://localhost:1455 at the end, which is
// the computer Agent X runs on when that is this one. Opened from the web (the
// server's web door, src/web-door/), it is not: the browser ends on a page that
// can't be reached, with the sign-in in its address. The user pastes that
// address here and the server finishes with it (/api/auth/login/paste).
//
// External deps: apiPost (shared.js).

function agentIsOnAnotherComputer() {
  return !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
}

// Fills `box` with the steps and the field; calls onDone once signed in.
function askForSignInAddress(box, authUrl, onDone) {
  if (!box) return;
  box.innerHTML = `
    <div style="font-size:.9rem;line-height:1.6;max-width:560px;margin-top:12px;text-align:left">
      <strong>Finish signing in</strong>
      <ol style="margin:6px 0 10px;padding-left:20px">
        <li>Sign in on the <a target="_blank" rel="noopener" style="color:var(--accent)">ChatGPT page</a>.</li>
        <li>Your browser will then say it can't reach a page. That's expected.</li>
        <li>Copy that page's whole address (it starts with <code>http://localhost:1455</code>) and paste it here.</li>
      </ol>
      <label for="sign-in-address" style="display:block;font-weight:600;margin-bottom:4px">Address of that page</label>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <input id="sign-in-address" type="text" autocomplete="off" spellcheck="false" placeholder="http://localhost:1455/auth/callback?code=…" style="flex:1;min-width:220px;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text)">
        <button type="button" class="action-btn primary">Finish</button>
      </div>
      <div role="status" style="margin-top:8px"></div>
    </div>`;
  box.querySelector('a').href = authUrl;
  const input = box.querySelector('input');
  const button = box.querySelector('button');
  const status = box.querySelector('[role="status"]');
  const submit = async () => {
    const address = input.value.trim();
    if (!address) { status.textContent = 'Paste the address first.'; return; }
    button.disabled = true;
    status.textContent = 'Signing in…';
    try {
      const r = await apiPost('/api/auth/login/paste', { address });
      if (r && r.error) throw new Error(r.error);
      box.innerHTML = '';
      onDone();
    } catch (e) {
      status.textContent = (e && e.message) || 'That did not work. Press Sign in again.';
      button.disabled = false;
    }
  };
  button.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}
