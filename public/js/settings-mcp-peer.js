// ── Settings: Add another Agent X (this machine's side as the caller) ──
//
// On the MCP servers list: enter the other machine's address, compare the
// code both screens show, confirm, and the other machine's owner presses
// Allow there (src/mcp-client/peer-pairing.ts, routes under
// /api/mcp-serve/owner/machines/). Then the machines this one is paired with,
// each with a new address (a new DHCP lease keeps the pin and the token) and
// Forget. Drawn from GET /api/mcp-serve by settings-mcp-serve.js, which
// redraws on every `mcpServe` change; posts go through its `post`.

var laxMcpPeer = (function () {
  /** The last refusal, kept across redraws until the next change takes. */
  var message = '';
  function root() { return document.getElementById('mcp-peer-add-body'); }
  function tell(text) {
    message = text || '';
    var line = document.getElementById('mcp-peer-msg');
    if (line) line.textContent = message;
  }
  function post(path, body) { return laxMcpServe.post(path, body, tell); }

  function pairingHtml(p) {
    var who = esc(p.serverName);
    if (p.state === 'confirm') {
      return '<div class="mcp-serve-card" data-peer-pairing="' + esc(p.id) + '"><p>Check that ' + who + ' shows this code:</p>'
        + '<div class="mcp-serve-code">' + esc(p.code) + '</div>'
        + '<div class="btn-row"><button class="action-btn primary" data-peer-act="confirm">The codes match</button><button class="btn" data-peer-act="cancel">Cancel</button></div>'
        + '<div class="mcp-serve-note">Different codes mean something sits between the two machines: cancel. After you confirm, press Allow on ' + who + '.</div></div>';
    }
    if (p.state === 'waiting') {
      return '<div class="mcp-serve-card" data-peer-pairing="' + esc(p.id) + '"><p>Waiting for ' + who + '\'s owner to press Allow there…</p>'
        + '<div class="btn-row"><button class="btn" data-peer-act="cancel">Cancel</button></div></div>';
    }
    if (p.state === 'failed') return '<div class="mcp-serve-card mcp-serve-warn"><p>Pairing with ' + who + ' failed: ' + esc(p.error || 'no answer') + '</p></div>';
    return '<div class="mcp-serve-card"><p>Paired with ' + who + '. Its tools are on the MCP servers list.</p></div>';
  }

  function machineHtml(m) {
    return '<div class="mcp-serve-card" data-peer-machine="' + esc(m.server) + '">'
      + '<div class="mcp-serve-caller-head"><strong>' + esc(m.server) + '</strong><span class="mcp-serve-kind">' + (m.connected ? 'Connected' : 'Not connected') + '</span></div>'
      + '<div class="mcp-serve-note"><code>' + esc(m.url) + '</code></div>'
      + '<div class="mcp-serve-inline"><label>New address</label><input class="field-input" data-peer-address placeholder="e.g. 192.168.1.21"/><button class="btn" data-peer-act="move">Save</button></div>'
      + '<div class="btn-row"><button class="btn danger" data-peer-act="forget">Forget</button></div></div>';
  }

  function draw(status) {
    var el = root();
    if (!el) return;
    if (!status) { el.innerHTML = '<p class="mcp-serve-note">Could not read the pairing status.</p>'; return; }
    var pairings = status.machinePairings || [];
    var machines = status.machines || [];
    var form = el.querySelector('[data-peer-form]');
    var kept = form ? { address: form.querySelector('#mcp-peer-address').value, name: form.querySelector('#mcp-peer-name').value, me: form.querySelector('#mcp-peer-myname').value } : null;
    el.innerHTML = '<div id="mcp-peer-msg" class="mcp-serve-msg" role="status">' + esc(message) + '</div>'
      + '<p class="mcp-serve-note">Pair with the Agent X on another of your computers on the same home or office network, so this agent can ask it for help. First, on that machine, turn on serving and the home network and press Pair another Agent X.</p>'
      + '<div data-peer-form class="mcp-serve-grid"><div class="mcp-serve-card">'
      + '<div class="field"><label class="field-label" for="mcp-peer-address">Its address</label><input class="field-input" id="mcp-peer-address" placeholder="e.g. 192.168.1.20"/></div>'
      + '<div class="field"><label class="field-label" for="mcp-peer-name">Name it here</label><input class="field-input" id="mcp-peer-name" maxlength="64" placeholder="e.g. office-pc"/><div class="field-hint">Letters, digits, _ or -. Its tools are listed under this name.</div></div>'
      + '<div class="field"><label class="field-label" for="mcp-peer-myname">This machine\'s name, as it will see it</label><input class="field-input" id="mcp-peer-myname" maxlength="80" value="' + esc(status.thisMachine || '') + '"/></div>'
      + '<div class="btn-row"><button class="action-btn primary" data-peer-act="pair">Pair</button></div>'
      + '</div>' + pairings.map(pairingHtml).join('') + '</div>'
      + (machines.length ? '<h4 class="mcp-serve-sub">Paired Agent X machines</h4><div class="mcp-serve-grid">' + machines.map(machineHtml).join('') + '</div>' : '');
    if (kept) {
      el.querySelector('#mcp-peer-address').value = kept.address;
      el.querySelector('#mcp-peer-name').value = kept.name;
      el.querySelector('#mcp-peer-myname').value = kept.me;
    }
    wire(el);
  }

  function val(el, selector) { var i = el.querySelector(selector); return i ? i.value.trim() : ''; }

  var ACTIONS = {
    pair: function (btn, el) {
      return post('/owner/machines/pair', { address: val(el, '#mcp-peer-address'), name: val(el, '#mcp-peer-name'), myName: val(el, '#mcp-peer-myname') });
    },
    confirm: function (btn) { return post('/owner/machines/confirm', { id: btn.closest('[data-peer-pairing]').getAttribute('data-peer-pairing') }); },
    cancel: function (btn) { return post('/machines/cancel', { id: btn.closest('[data-peer-pairing]').getAttribute('data-peer-pairing') }); },
    move: function (btn) {
      var card = btn.closest('[data-peer-machine]');
      return post('/owner/machines/address', { server: card.getAttribute('data-peer-machine'), address: val(card, '[data-peer-address]') });
    },
    forget: function (btn) {
      var server = btn.closest('[data-peer-machine]').getAttribute('data-peer-machine');
      if (typeof confirm === 'function' && !confirm('Forget ' + server + '? This machine stops calling it; pair again to reach it.')) return null;
      return post('/machines/forget', { server: server });
    },
  };

  function wire(el) {
    if (el.dataset.wired) return;
    el.dataset.wired = '1';
    el.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('[data-peer-act]');
      if (btn && ACTIONS[btn.getAttribute('data-peer-act')]) ACTIONS[btn.getAttribute('data-peer-act')](btn, el);
    });
  }

  return { draw: draw };
})();
