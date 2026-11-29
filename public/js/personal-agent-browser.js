// ── A personal agent's browser, in its settings ──
//
// Browser in an agent's settings (personal-agents.js): whose sign-ins its
// browser carries, and what that leaves it signed in to.
//
//   Its own sign-ins (how every agent starts): a browser profile of the
//   agent's, signed in nowhere until the user signs it in. The section lists
//   the sites it is signed in to, each with Sign out, and Sign out of
//   everything. Signing an agent out touches nothing of the user's.
//
//   Your sign-ins: the agent browses as the user. Nothing of the agent's can
//   be signed out, so a site is taken away from this agent instead (untick
//   it): the agent may not open it or read its pages.
//
// Under Connectors it also says when a connector is off for the agent but its
// browser is signed in to that service's site: the other door is still open.
//
// GET /api/personal-agents/<id>/browser, POST …/browser/sign-out, POST
// …/browser/sign-out-all (src/routes/agents/personal-browser.ts). The choice
// of sign-ins and the sites taken away are saved with the card (PATCH).
//
// External deps: apiFetch (shared-api.js).

var laxAgentBrowser = (function () {
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function post(agent, path, body) {
    return apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/browser/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, data: data }; });
    });
  }

  function choice(container, value, label, note, checked) {
    var row = el('label', 'agent-browser-choice');
    var radio = el('input');
    radio.type = 'radio';
    radio.name = 'agent-browser-mode';
    radio.value = value;
    radio.checked = checked;
    row.appendChild(radio);
    var words = el('span');
    words.appendChild(el('span', 'agent-connector-name', label));
    words.appendChild(el('span', 'agent-card-label', ' ' + note));
    row.appendChild(words);
    container.appendChild(row);
    return radio;
  }

  /** The agent's own profile: what it is signed in to, and signing it out. */
  function paintOwn(list, agent, state, repaint) {
    if (!state.listed) {
      list.appendChild(el('div', 'collab-card-note', 'The list of sites it is signed in to needs the desktop app. You can still sign it out of everything.'));
    } else if (state.sites.length === 0) {
      list.appendChild(el('div', 'collab-card-note', 'Not signed in anywhere. To sign it in to a site, ask it in its chat to open the site, then sign in yourself in the browser pane.'));
    }
    var error = el('div', 'collab-card-error');
    state.sites.forEach(function (entry) {
      var row = el('div', 'agent-browser-site');
      row.appendChild(el('span', 'agent-connector-name', entry.site));
      var out = el('button', 'own-copy-btn quiet', 'Sign out');
      out.type = 'button';
      out.title = 'Sign this agent out of ' + entry.site + '. Your own sign-in there is not touched.';
      out.addEventListener('click', function () {
        out.disabled = true;
        post(agent, 'sign-out', { site: entry.site }).then(function (r) {
          if (r.ok) repaint(); else { error.textContent = r.data.error || 'That did not work.'; out.disabled = false; }
        }).catch(function () { error.textContent = 'Could not reach the server.'; out.disabled = false; });
      });
      row.appendChild(out);
      list.appendChild(row);
    });
    var all = el('button', 'own-copy-btn quiet', 'Sign out of everything');
    all.type = 'button';
    all.addEventListener('click', function () {
      if (!window.confirm('Sign ' + agent.name + ' out of every site? Your own sign-ins are not touched.')) return;
      all.disabled = true;
      post(agent, 'sign-out-all').then(function (r) {
        if (r.ok) repaint(); else { error.textContent = r.data.error || 'That did not work.'; all.disabled = false; }
      }).catch(function () { error.textContent = 'Could not reach the server.'; all.disabled = false; });
    });
    list.appendChild(all);
    list.appendChild(error);
  }

  /** On the user's sign-ins: one tick per site, unticked is taken away. */
  function paintShared(list, state) {
    var sites = state.sites.map(function (entry) { return entry.site; });
    (state.blockedSites || []).forEach(function (site) { if (sites.indexOf(site) === -1) sites.push(site); });
    if (!state.listed) list.appendChild(el('div', 'collab-card-note', 'The list of sites you are signed in to needs the desktop app.'));
    if (sites.length === 0) return;
    list.appendChild(el('div', 'collab-card-note', 'Untick a site to take it away from this agent: it may not open it or read its pages. You stay signed in. A page of another site it is on can still load things from that site.'));
    sites.sort().forEach(function (site) {
      var row = el('label', 'agent-browser-site');
      var box = el('input');
      box.type = 'checkbox';
      box.value = site;
      box.className = 'agent-browser-allowed';
      box.checked = (state.blockedSites || []).indexOf(site) === -1;
      row.appendChild(box);
      row.appendChild(el('span', 'agent-connector-name', site));
      list.appendChild(row);
    });
  }

  /** Under a connector that is off: its service is still reached in the browser. */
  function paintOtherDoors(connectors, state) {
    if (!connectors) return;
    Array.prototype.forEach.call(connectors.querySelectorAll('.agent-other-door'), function (old) { old.remove(); });
    (state.otherDoors || []).forEach(function (door) {
      var box = Array.prototype.filter.call(connectors.querySelectorAll('input[type=checkbox]'), function (b) { return b.value === door.connectorId; })[0];
      if (!box || box.checked) return;
      var how = state.mode === 'own' ? 'Sign it out of ' + door.site + ' under Browser to close that.' : 'Take ' + door.site + ' away from it under Browser to close that.';
      var warning = el('div', 'agent-other-door', 'Off here, but its browser is signed in to ' + door.site + ', so it can still reach ' + door.name + ' there. ' + how);
      box.parentNode.parentNode.insertBefore(warning, box.parentNode.nextSibling);
    });
  }

  /** The Browser section, into `container`. `connectors` is the Connectors list, for the other-door notes. */
  function paint(container, agent, connectors) {
    container.textContent = '';
    var own = choice(container, 'own', 'Its own sign-ins.', 'It starts signed in nowhere, and you sign it in to the sites it needs.', agent.browser !== 'shared');
    choice(container, 'shared', 'Your sign-ins.', 'It browses as you, on every site you are signed in to.', agent.browser === 'shared');
    var list = el('div', 'agent-browser-sites');
    container.appendChild(list);
    container.dataset.loaded = '1';
    function load() {
      list.textContent = '';
      list.appendChild(el('div', 'collab-card-note', 'Loading…'));
      apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/browser')
        .then(function (res) { return res && res.ok ? res.json() : null; })
        .then(function (state) {
          list.textContent = '';
          if (!state) { list.appendChild(el('div', 'collab-card-note', 'Could not read what it is signed in to.')); return; }
          // What is listed is the saved choice; a change of choice shows after Save.
          if (state.mode === 'own') paintOwn(list, agent, state, load); else paintShared(list, state);
          paintOtherDoors(connectors, state);
        })
        .catch(function () { list.textContent = ''; list.appendChild(el('div', 'collab-card-note', 'Could not read what it is signed in to.')); });
    }
    own.addEventListener('change', function () { /* saved with the card */ });
    load();
  }

  /** What Save sends: the choice, and, on the user's sign-ins, the sites taken away. */
  function read(container) {
    var picked = container.querySelector('input[name=agent-browser-mode]:checked');
    var patch = { browser: picked && picked.value === 'shared' ? 'shared' : 'own' };
    var boxes = container.querySelectorAll('.agent-browser-allowed');
    if (boxes.length > 0) {
      patch.blockedSites = Array.prototype.filter.call(boxes, function (box) { return !box.checked; }).map(function (box) { return box.value; });
    }
    return patch;
  }

  return { paint: paint, read: read };
})();
