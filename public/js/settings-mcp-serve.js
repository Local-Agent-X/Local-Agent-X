// ── Settings: This machine as an MCP server ──
//
// The owner's panel over GET /api/mcp-serve (src/routes/mcp-serve.ts): serving
// on or off and its port, the home network with what the operating system may
// ask, this machine's name, Pair (the window, the code, Allow), the apps on
// this computer waiting for an answer (with the warning that what LAX sends
// them leaves its protections), the callers (another Agent X or an approved
// app, each with its day, threads and Revoke), and the activity by thread,
// each thread one click from opening. The "Add another Agent X" box on the MCP
// servers list (settings-mcp-peer.js) draws from the same status.
//
// Every change posts to the route, which writes the setting and broadcasts
// `settings_changed` with `mcpServe`; every open tab redraws on that key
// (chat-ws-handler-misc.js). Every caller-chosen or caller-sent word is
// escaped; names are the ones the owner confirmed.

var laxMcpServe = (function () {
  var status = null;
  var threads = [];
  var loading = null;
  var again = false;
  /** The last refusal, kept across redraws until the next change takes. */
  var message = '';

  function panel() { return document.getElementById('mcp-serve-panel'); }
  /** A count as text: esc() draws 0 as nothing. */
  function num(n) { return String(Number(n) || 0); }

  /** Say what happened at the top of the panel, as a status line. */
  function say(text) {
    message = text || '';
    var el = document.getElementById('mcp-serve-msg');
    if (el) el.textContent = message;
  }

  /**
   * POST a change and redraw from the status (also when the socket that
   * carries `settings_changed` is down). A refusal is shown, never thrown,
   * at the top of the panel or by `tell` (the add box's own line); the
   * answer, or null when it did not take.
   */
  async function post(path, body, tell) {
    var res = null;
    var shown = tell || say;
    try {
      res = await apiPost('/api/mcp-serve' + path, body || {});
      shown(res && res.error ? res.error : '');
    } catch (e) {
      shown('Could not reach Local Agent X: ' + (e && e.message ? e.message : 'request failed'));
    }
    await load();
    return res && !res.error ? res : null;
  }

  /** Read the status and redraw. A call while a read is under way reads again after it, so a change is never drawn from a read made before it. */
  async function load() {
    if (loading) { again = true; return loading; }
    loading = (async function () {
      do {
        again = false;
        try {
          var got = await Promise.all([apiJson('/api/mcp-serve'), apiJson('/api/mcp-serve/activity')]);
          status = got[0] || null;
          threads = (got[1] && got[1].threads) || [];
        } catch (e) {
          status = null;
        }
      } while (again);
      draw();
      if (window.laxMcpPeer) window.laxMcpPeer.draw(status);
    })();
    try { await loading; } finally { loading = null; }
  }

  function kindText(kind) { return kind === 'machine' ? 'Another Agent X' : 'App on this computer'; }

  function timeText(ms) {
    var d = new Date(ms);
    return isNaN(d.getTime()) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function servingHtml(s) {
    var v = s.serving;
    var listening = v.listening || {};
    var state = !v.enabled ? 'Off' : listening.loopback ? 'On: this computer can reach it at 127.0.0.1:' + listening.loopback : 'On, but not listening: the port may be in use';
    var home = !v.homeNetwork ? 'Off' : listening.homeNetwork ? 'On: your home network can reach it on port ' + listening.homeNetwork + ', over TLS' : v.enabled ? 'On, but not listening: the port may be in use' : 'On once serving is on';
    return '<div class="mcp-serve-grid">'
      + '<div class="mcp-serve-card">'
      + '<label class="mcp-serve-switch"><input type="checkbox" data-serve-switch="enabled"' + (v.enabled ? ' checked' : '') + '/> <span>Serve this machine\'s agent</span></label>'
      + '<div class="mcp-serve-note">' + esc(state) + '</div>'
      + '<div class="mcp-serve-inline"><label for="mcp-serve-port">Port on this computer</label><input class="field-input" id="mcp-serve-port" type="number" min="1" max="65535" value="' + num(v.port) + '"/><button class="btn" data-serve-act="port">Save</button></div>'
      + '<div class="mcp-serve-note">This machine\'s name: <strong>' + esc(s.thisMachine || '') + '</strong>. It offers this name when it pairs with another Agent X; that machine\'s owner confirms the name they know it by.</div>'
      + '</div>'
      + '<div class="mcp-serve-card">'
      + '<label class="mcp-serve-switch"><input type="checkbox" data-serve-switch="homeNetwork"' + (v.homeNetwork ? ' checked' : '') + '/> <span>Answer my home network</span></label>'
      + '<div class="mcp-serve-note">' + esc(home) + '. Another Agent X on the same home or office network can pair with this machine; one somewhere else cannot reach it.</div>'
      + '<div class="mcp-serve-inline"><label for="mcp-serve-lan-port">Home network port</label><input class="field-input" id="mcp-serve-lan-port" type="number" min="1" max="65535" value="' + num(v.lanPort) + '"/><button class="btn" data-serve-act="lanPort">Save</button></div>'
      + (s.systemPrompt ? '<div class="mcp-serve-note mcp-serve-os">' + esc(s.systemPrompt) + '</div>' : '')
      + (s.pin ? '<div class="mcp-serve-note">Certificate pin: <code class="mcp-serve-pin">' + esc(s.pin) + '</code></div>' : '')
      + '</div></div>';
  }

  function pairingHtml(s) {
    var p = s.pairing || { open: false };
    var ready = s.serving.enabled && s.serving.homeNetwork;
    var a = p.attempt;
    var body;
    if (a && a.state === 'compare-codes') {
      body = '<p>' + esc(a.callerName) + ' wants to pair. Check that the other machine shows this code:</p>'
        + '<div class="mcp-serve-code" data-serve-code="' + esc(a.code) + '">' + esc(a.code) + '</div>'
        + '<div class="mcp-serve-inline"><label for="mcp-serve-pair-name">Name it</label><input class="field-input" id="mcp-serve-pair-name" maxlength="80" value="' + esc(a.callerName) + '"/></div>'
        + '<div class="btn-row"><button class="action-btn primary" data-serve-act="allow">Allow</button><button class="btn" data-serve-act="deny">Deny</button></div>'
        + '<div class="mcp-serve-note">Allow only when the codes match. Different codes mean something sits between the two machines.</div>';
    } else if (a) {
      var words = { 'waiting-for-code': esc(a.callerName) + ' is connecting…', allowed: 'Allowed. Waiting for the other machine to finish.', denied: 'Denied.' };
      body = '<p>' + (words[a.state] || '') + '</p>';
    } else if (p.open) {
      body = '<p>Waiting for the other machine. On it, open Settings → Tools &amp; Integrations → Add another Agent X and enter this machine\'s address.'
        + (p.closesAt ? ' The window closes at ' + esc(timeText(p.closesAt)) + '.' : '') + '</p>'
        + '<div class="btn-row"><button class="btn" data-serve-act="deny">Close the window</button></div>';
    } else {
      body = '<div class="btn-row"><button class="action-btn primary" data-serve-act="pair"' + (ready ? '' : ' disabled') + '>Pair another Agent X</button></div>'
        + (ready ? '' : '<div class="mcp-serve-note">Turn serving and the home network on first.</div>');
    }
    return '<div class="mcp-serve-card" data-serve-pairing><h4>Pair</h4>' + body + '</div>';
  }

  function appsHtml(s) {
    var apps = s.appRequests || [];
    if (!apps.length) return '';
    return '<div class="mcp-serve-card mcp-serve-warn"><h4>Apps on this computer asking to connect</h4>' + apps.map(function (r) {
      return '<div class="mcp-serve-app" data-serve-app="' + esc(r.id) + '">'
        + '<p>' + esc(r.card) + '</p>'
        + '<div class="mcp-serve-inline"><label>Name it</label><input class="field-input" data-serve-app-name maxlength="80" value="' + esc(r.name) + '"/></div>'
        + '<div class="btn-row"><button class="action-btn primary" data-serve-act="approve">Approve</button><button class="btn" data-serve-act="decline">Decline</button></div>'
        + '<div class="mcp-serve-note">Asked ' + esc(timeText(r.requestedAt)) + '. The request lapses at ' + esc(timeText(r.expiresAt)) + '.</div></div>';
    }).join('') + '</div>';
  }

  function refusalsText(r) {
    var parts = Object.keys(r || {}).map(function (k) { return k.replace(/_/g, ' ') + ' ' + r[k]; });
    return parts.length ? 'Refused since this start: ' + parts.join(', ') : 'Nothing refused since this start';
  }

  function callersHtml(s) {
    var peers = s.peers || [];
    var list = peers.length ? peers.map(function (p) {
      var watches = p.access === 'watch';
      return '<div class="mcp-serve-card mcp-serve-caller" data-serve-peer="' + esc(p.id) + '">'
        + '<div class="mcp-serve-caller-head"><strong>' + esc(p.name) + '</strong><span class="mcp-serve-kind">' + esc(kindText(p.kind)) + '</span></div>'
        + '<div class="mcp-serve-note">' + (watches ? 'Only watches: it sees what your agents are doing and cannot ask your agent to do anything.' : 'Can ask your agent to do things. Turns today: ' + num(p.turnsToday) + ' of ' + num(p.turnsPerDay) + '. Threads in your chat list: ' + num(p.threads) + ' of ' + num(p.threadLimit) + '.') + '</div>'
        + '<div class="mcp-serve-note">' + esc(refusalsText(p.refusals)) + '</div>'
        + (watches ? '' : '<div class="mcp-serve-inline"><label>Turns a day</label><input class="field-input" data-serve-limit type="number" min="0" max="10000" value="' + num(p.turnsPerDay) + '"/><button class="btn" data-serve-act="limit">Save</button></div>')
        + '<div class="btn-row"><button class="btn danger" data-serve-act="revoke">Revoke</button></div></div>';
    }).join('') : '<p class="mcp-serve-note">No one is approved yet. Pair another Agent X, or approve an app when it asks.</p>';
    return '<h4 class="mcp-serve-sub">Who may call this machine</h4><div class="mcp-serve-grid">' + list + '</div>';
  }

  function activityHtml(s) {
    var names = {};
    (s.peers || []).forEach(function (p) { names[p.id] = p.name; });
    var rows = threads.map(function (t) {
      var who = names[t.peerId] ? esc(names[t.peerId]) : '<em>a removed caller</em>';
      var how = t.lastOutcome === 'failed' ? 'last turn failed' : t.lastOutcome === 'done' ? 'answered' : 'running or unfinished';
      return '<li class="mcp-serve-thread"><span class="mcp-serve-thread-who">' + who + '</span>'
        + '<span class="mcp-serve-thread-name">' + esc(t.thread) + '</span>'
        + '<span class="mcp-serve-note">' + num(t.turns) + ' turn' + (t.turns === 1 ? '' : 's') + ', ' + esc(how) + ', ' + esc(timeText(t.lastAt)) + (t.listed ? '' : ', off your chat list') + '</span>'
        + '<button class="btn" data-serve-open="' + esc(t.sessionId) + '" data-serve-title="' + esc((names[t.peerId] || 'Caller') + ': ' + t.thread) + '">Open</button></li>';
    }).join('');
    return '<h4 class="mcp-serve-sub">Activity</h4>' + (rows ? '<ul class="mcp-serve-threads">' + rows + '</ul>' : '<p class="mcp-serve-note">No caller has asked anything in the last 30 days.</p>');
  }

  function draw() {
    var el = panel();
    if (!el) return;
    if (!status || !status.serving) { el.innerHTML = '<p class="mcp-serve-note">Could not read the serving setting.</p>'; return; }
    el.innerHTML = '<div id="mcp-serve-msg" class="mcp-serve-msg" role="status">' + esc(message) + '</div>'
      + servingHtml(status) + '<div class="mcp-serve-grid">' + pairingHtml(status) + appsHtml(status) + '</div>'
      + callersHtml(status) + activityHtml(status);
  }

  /** Open a peer thread by id, also one taken off the chat list (its transcript is kept). */
  function openThread(id, title) {
    if (typeof chats === 'undefined' || !Array.isArray(chats)) return;
    if (!chats.some(function (c) { return c.id === id; })) {
      var now = Date.now();
      chats.unshift({ id: id, title: title, messages: [], createdAt: now, updatedAt: now, _needsHydrate: true, _partial: true });
    }
    if (typeof closeSettings === 'function') closeSettings();
    if (typeof selectChat === 'function') selectChat(id);
  }

  function valueOf(root, selector) {
    var input = root && root.querySelector(selector);
    return input ? input.value : '';
  }

  var ACTIONS = {
    port: function () { return post('/owner/serving', { port: Number(valueOf(panel(), '#mcp-serve-port')) }); },
    lanPort: function () { return post('/owner/serving', { lanPort: Number(valueOf(panel(), '#mcp-serve-lan-port')) }); },
    pair: function () { return post('/pairing/open'); },
    deny: function () { return post('/pairing/close'); },
    allow: function () {
      var code = panel().querySelector('[data-serve-code]');
      return post('/owner/pairing/allow', { name: valueOf(panel(), '#mcp-serve-pair-name').trim(), code: code ? code.getAttribute('data-serve-code') : '' });
    },
    approve: function (btn) {
      var row = btn.closest('[data-serve-app]');
      return post('/owner/apps/approve', { id: row.getAttribute('data-serve-app'), name: valueOf(row, '[data-serve-app-name]').trim() });
    },
    decline: function (btn) { return post('/apps/decline', { id: btn.closest('[data-serve-app]').getAttribute('data-serve-app') }); },
    limit: function (btn) {
      var row = btn.closest('[data-serve-peer]');
      return post('/owner/peers/limit', { id: row.getAttribute('data-serve-peer'), turnsPerDay: Number(valueOf(row, '[data-serve-limit]')) });
    },
    revoke: function (btn) {
      var row = btn.closest('[data-serve-peer]');
      var name = row.querySelector('strong') ? row.querySelector('strong').textContent : 'this caller';
      if (typeof confirm === 'function' && !confirm('Revoke ' + name + '? It can no longer call this machine, and any turns it has running stop.')) return null;
      return post('/peers/revoke', { id: row.getAttribute('data-serve-peer') });
    },
  };

  function wire() {
    var el = panel();
    if (!el || el.dataset.wired) return;
    el.dataset.wired = '1';
    el.addEventListener('click', function (e) {
      var opener = e.target.closest && e.target.closest('[data-serve-open]');
      if (opener) { openThread(opener.getAttribute('data-serve-open'), opener.getAttribute('data-serve-title')); return; }
      var btn = e.target.closest && e.target.closest('[data-serve-act]');
      if (btn && ACTIONS[btn.getAttribute('data-serve-act')]) ACTIONS[btn.getAttribute('data-serve-act')](btn);
    });
    el.addEventListener('change', function (e) {
      var key = e.target.getAttribute && e.target.getAttribute('data-serve-switch');
      if (!key) return;
      var body = {};
      body[key] = !!e.target.checked;
      post('/owner/serving', body);
    });
  }

  return { load: function () { wire(); return load(); }, post: post, status: function () { return status; } };
})();

/** Settings opens, or another tab or the agent changed the setting (chat-ws-handler-misc.js). */
function loadMcpServe() { return laxMcpServe.load(); }
