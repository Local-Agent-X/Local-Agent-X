// ── A personal agent's voice ──
// The Voice control in an agent's settings (personal-agent-settings.js): the
// voice a call in its chat speaks in, and the voice its replies are said in on
// a call in a room (src/agents/personal-voice.ts). Its choices are the voices a
// call here can speak: the Kokoro voices (GET /api/voice/tier4/voices) and the
// user's own cloned voices (GET /api/voices/voxcpm, as vx:<id>). "Your voice"
// leaves it on the user's own voice setting. Saved with the card's Save.
// `ofChat` is the voice a call in a chat starts in (chat-voice-mic.js).
//
// External deps: apiFetch (shared-api.js); laxPersonalAgents (personal-agents.js);
// window.laxAgentVoice.

var laxAgentVoice = (function () {
  function option(value, label) {
    var node = document.createElement('option');
    node.value = value;
    node.textContent = label;
    return node;
  }

  function group(label, voices) {
    var node = document.createElement('optgroup');
    node.label = label;
    voices.forEach(function (v) { node.appendChild(option(v.id, v.name)); });
    return node;
  }

  function json(path) {
    return apiFetch(path).then(function (res) { return res && res.ok ? res.json() : null; }).catch(function () { return null; });
  }

  /** Kokoro's voices, English first, each named with its accent and gender. */
  function kokoroVoices(data) {
    var voices = data && Array.isArray(data.voices) ? data.voices.slice() : [];
    voices.sort(function (a, b) {
      var ae = (a.language || '').indexOf('en') === 0 ? 0 : 1, be = (b.language || '').indexOf('en') === 0 ? 0 : 1;
      return ae - be || String(a.id).localeCompare(String(b.id));
    });
    return voices.map(function (v) {
      var name = String(v.name || v.id);
      var about = [v.language, v.gender].filter(Boolean).join(', ');
      return { id: v.id, name: name.charAt(0).toUpperCase() + name.slice(1) + (about ? ' (' + about + ')' : '') };
    });
  }

  function cloneVoices(data) {
    var clones = data && Array.isArray(data.clones) ? data.clones : [];
    return clones.filter(function (c) { return c && typeof c.id === 'string'; })
      .map(function (c) { return { id: 'vx:' + c.id, name: c.name || c.id }; });
  }

  /** The Voice select for `agent`. Its value is sent only once the voices have
   *  loaded (`dataset.loaded`), so a list that never came cannot clear a voice. */
  function picker(agent) {
    var select = document.createElement('select');
    select.className = 'agent-card-input agent-voice-select';
    select.appendChild(option('', 'Your voice (as in Settings)'));
    // The saved voice shows at once, before the list arrives.
    if (agent.voice) select.appendChild(option(agent.voice, agent.voice));
    select.value = agent.voice || '';
    Promise.all([json('/api/voice/tier4/voices'), json('/api/voices/voxcpm')]).then(function (lists) {
      var builtIn = kokoroVoices(lists[0]);
      var clones = cloneVoices(lists[1]);
      while (select.options.length > 1) select.remove(1);
      if (clones.length) select.appendChild(group('Your cloned voices', clones));
      if (builtIn.length) select.appendChild(group('Voices', builtIn));
      // A saved voice no longer offered (a clone since deleted) stays chosen until changed.
      var known = builtIn.concat(clones).some(function (v) { return v.id === agent.voice; });
      if (agent.voice && !known) select.appendChild(option(agent.voice, agent.voice + ' (not available now)'));
      select.value = agent.voice || '';
      select.dataset.loaded = '1';
    });
    return select;
  }

  /** What Save sends for the select: its voice, or undefined while the list is loading. */
  function read(select) {
    return select && select.dataset.loaded ? select.value : undefined;
  }

  /** The voice of the agent whose chat this is, or '' (the call's own voice). */
  function ofChat(chatId) {
    var agent = window.laxPersonalAgents && chatId ? window.laxPersonalAgents.ofChat(chatId) : null;
    return (agent && agent.voice) || '';
  }

  return { picker: picker, read: read, ofChat: ofChat };
})();
try { window.laxAgentVoice = laxAgentVoice; } catch (e) { /* no window: a test */ }
