// The sign-in card in the chat (request_sign_in): the service's access choices
// and its button, for the user to press. It is drawn on the card
// secret-modal.js keeps in the chat that asked, and signs in the way the
// service's Settings panel does (runSignIn, settings-signin.js).

(function () {
  const E = (text) => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** Draw it on `card`. `answer(text)` closes the card and tells the agent. */
  function renderSignInCard(card, request, answer) {
    const options = (request.options || []).map(option =>
      `<label class="cat-check"><input type="checkbox" data-card-option="${E(option.id)}"${option.checked ? ' checked' : ''}/> ${E(option.label)}</label>`).join('');
    const accounts = request.accounts || [];
    card.innerHTML = `<div id="secret-modal">
      <h3 style="font-family:var(--mono);color:var(--accent);font-size:.95rem;margin-bottom:10px">Sign in to ${E(request.name)}</h3>
      <div style="color:var(--text);font-size:.82rem;line-height:1.5;margin-bottom:10px">${E(request.reason)}</div>
      ${accounts.length ? `<div style="color:var(--muted);font-size:.78rem;margin-bottom:10px">Signed in now: ${E(accounts.join(', '))}</div>` : ''}
      ${options ? `<div style="color:var(--muted);font-size:.78rem">Also let your agent:</div>${options}` : ''}
      <div data-card-result class="cat-result" role="status" aria-live="polite" hidden></div>
      <div style="display:flex;gap:10px;margin-top:16px;justify-content:flex-end">
        <button type="button" class="action-btn secondary" data-card-cancel>Cancel</button>
        <button type="button" class="action-btn primary" data-card-go>Sign in</button>
      </div></div>`;
    const show = (state, text, link) => {
      const box = card.querySelector('[data-card-result]');
      box.hidden = false;
      box.className = 'cat-result ' + state;
      box.textContent = text;
      if (link) {
        const a = document.createElement('a');
        a.href = link; a.target = '_blank'; a.rel = 'noopener'; a.className = 'cat-link'; a.textContent = ' Open it again';
        box.appendChild(a);
      }
    };
    let closed = false;
    const close = (text) => { if (!closed) { closed = true; answer(text); } };
    card.querySelector('[data-card-cancel]').addEventListener('click', () => close(`I cancelled the sign-in to ${request.name}.`));
    card.querySelector('[data-card-go]').addEventListener('click', () => {
      const chosen = [...card.querySelectorAll('[data-card-option]:checked')].map(box => box.dataset.cardOption);
      runSignIn({ id: request.id, options: chosen }, show, (account) => close(`I signed in to ${request.name}${account ? ' as ' + account : ''}. Go ahead.`));
    });
  }

  window.renderSignInCard = renderSignInCard;
})();
