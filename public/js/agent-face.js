// ── A personal agent's face ──
// The picture the user gave an agent (src/agents/personal-avatar.ts), or its
// icon when it has none: one painter for every place an agent shows (its
// sidebar row, its card and page in the Agents hub, a room's faces), and the
// Picture control in its settings. Reads AUTH_TOKEN / API (app-state.js) and
// apiFetch; window.laxAgentFace.

var laxAgentFace = (function () {
  var FALLBACK = '\u{1F9D1}‍\u{1F4BC}';
  /** The picture is shrunk to this many pixels a side before it is sent. */
  var SIDE = 512;

  /** Pictures fetched this page, by agent id and version: a blob: address each.
   *  The route takes the token only in the Authorization header (an <img>
   *  sends none, and a token in a URL lands in logs), so it is fetched. */
  var loaded = {};

  /** The picture's route: versioned, so a new picture is a new address. */
  function url(agent) {
    if (!agent || !agent.avatar) return '';
    return '/api/personal-agents/' + encodeURIComponent(agent.id) + '/avatar?v=' + encodeURIComponent(agent.avatar);
  }

  /** A blob: address of the agent's picture, fetched once per version. */
  function pictureOf(agent) {
    var key = agent.id + ':' + agent.avatar;
    if (!loaded[key]) {
      loaded[key] = apiFetch(url(agent)).then(function (res) {
        if (!res.ok) throw new Error('no picture');
        return res.blob();
      }).then(function (blob) { return URL.createObjectURL(blob); });
      // A failed fetch is asked again next time.
      loaded[key].catch(function () { delete loaded[key]; });
    }
    return loaded[key];
  }

  function icon(el, agent) {
    el.classList.remove('has-picture');
    el.textContent = (agent && agent.icon) || FALLBACK;
  }

  /** Draw the agent's face into `el`: its picture, else its icon (also while
   *  the picture loads, and if it can't). */
  function paint(el, agent) {
    if (!el) return;
    var key = agent && agent.avatar ? agent.id + ':' + agent.avatar : '';
    if (key && el.dataset.face === key && el.querySelector('img.agent-face-img')) return;
    el.dataset.face = key;
    icon(el, agent);
    if (!key || typeof apiFetch !== 'function') return;
    pictureOf(agent).then(function (src) {
      if (el.dataset.face !== key) return; // repainted for another agent meanwhile
      var img = document.createElement('img');
      img.className = 'agent-face-img';
      img.alt = '';
      img.draggable = false;
      img.src = src;
      el.textContent = '';
      el.classList.add('has-picture');
      el.appendChild(img);
    }).catch(function () { /* its icon stays */ });
  }

  /** The chosen file as a square WebP data URL, at most SIDE pixels a side. */
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('That file could not be read')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('That is not a picture')); };
        img.onload = function () {
          var side = Math.min(img.width, img.height);
          var out = Math.min(SIDE, side);
          var canvas = document.createElement('canvas');
          canvas.width = out; canvas.height = out;
          // The middle square of the picture, so a face sits in the circle.
          canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, out, out);
          resolve(canvas.toDataURL('image/webp', 0.85));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function send(method, agent, body) {
    var opts = { method: method, headers: { 'Content-Type': 'application/json' } };
    if (body) opts.body = JSON.stringify(body);
    return apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/avatar', opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || 'The picture was not saved');
        return data;
      });
    });
  }

  /** Pick a picture for the agent and save it at once: the file dialog, then
   *  shrink and send. `hooks.saving()` once a file is picked, `hooks.done(version)`
   *  when saved, `hooks.failed(message)` when not; a cancelled dialog calls none.
   *  The desktop tells every tab and the phone. */
  function choose(agent, hooks) {
    var file = document.createElement('input');
    file.type = 'file';
    file.accept = 'image/png,image/jpeg,image/webp';
    file.addEventListener('change', function () {
      var picked = file.files && file.files[0];
      if (!picked) return;
      if (hooks.saving) hooks.saving();
      shrink(picked).then(function (image) { return send('PUT', agent, { image: image }); })
        .then(function (data) { agent.avatar = data.avatar; hooks.done(data.avatar); })
        .catch(function (e) { hooks.failed(e.message); });
    });
    file.click();
  }

  /** The Picture control in an agent's settings: its face, Choose and Remove.
   *  Saved at once; the desktop tells every tab and the phone. */
  function picker(agent) {
    var row = document.createElement('div');
    row.className = 'agent-face-picker';
    var face = document.createElement('span');
    face.className = 'agent-face agent-face-large';
    paint(face, agent);
    var chooseBtn = document.createElement('button');
    chooseBtn.type = 'button';
    chooseBtn.className = 'own-copy-btn quiet';
    chooseBtn.textContent = agent.avatar ? 'Change picture…' : 'Choose a picture…';
    var remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'own-copy-btn quiet';
    remove.textContent = 'Remove';
    remove.hidden = !agent.avatar;
    var note = document.createElement('span');
    note.className = 'collab-card-note';
    function done(version) {
      agent.avatar = version || undefined;
      paint(face, agent);
      chooseBtn.textContent = version ? 'Change picture…' : 'Choose a picture…';
      remove.hidden = !version;
      note.textContent = '';
    }
    var hooks = {
      saving: function () { note.textContent = 'Saving…'; },
      done: done,
      failed: function (message) { note.textContent = message; },
    };
    // The face itself opens the dialog too, as on the agent's page.
    face.classList.add('agent-face-choose');
    face.title = 'Change picture';
    face.addEventListener('click', function () { choose(agent, hooks); });
    chooseBtn.addEventListener('click', function () { choose(agent, hooks); });
    remove.addEventListener('click', function () {
      send('DELETE', agent).then(function () { done(''); }).catch(function (e) { note.textContent = e.message; });
    });
    row.appendChild(face);
    row.appendChild(chooseBtn);
    row.appendChild(remove);
    row.appendChild(note);
    return row;
  }

  return { url: url, paint: paint, picker: picker, choose: choose };
})();
try { window.laxAgentFace = laxAgentFace; } catch (e) { /* no window: a test */ }
