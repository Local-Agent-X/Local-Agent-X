// ANDROID sidebar tab — status/start/stop chrome around the canvas that
// android-view-client.js paints (frames come from src/android/frame-stream.ts
// polling adb server-side; this file never talks to adb directly, only the
// HTTP control routes in src/routes/settings/android.ts).
//
// The tab shows one device: the one an agent is driving when there is one,
// else the first connected. While it is open its status poll names that device
// (?view=), which is what keeps the device's feed running server-side, so a
// phone over USB shows the same as an emulator this app booted. And the tab
// opens itself the first time the agent of the chat on screen uses the
// `android` tool, the way the Browser tab does for a page.
(function () {
  'use strict';

  var POLL_MS = 3000;
  var pollTimer = null;
  var viewDetach = null;
  var currentSerial = null;
  // While the emulator boots (up to a minute and a half) the poll must not
  // read "No device connected." over it, nor offer Start a second time.
  var starting = false;

  // Every route is behind the app's token (shared-api.js). The tab once used a
  // bare fetch, so each call came back 401: the header read "No device
  // connected." over a mirrored phone, and Start did nothing (2026-12-03).
  function api(path, body) {
    var opts = body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    };
    return apiFetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status);
        return data;
      });
    });
  }

  function setStatus(text) {
    var el = document.getElementById('android-status');
    if (el) el.textContent = text;
  }

  // Stop kills an emulator; a phone is not ours to switch off.
  function setButtons(serial) {
    var startBtn = document.getElementById('android-start-btn');
    var stopBtn = document.getElementById('android-stop-btn');
    if (startBtn) startBtn.disabled = !!serial || starting;
    if (stopBtn) stopBtn.disabled = !serial || serial.indexOf('emulator-') !== 0;
  }

  // The device an agent holds is the one worth watching.
  function deviceToShow(devices) {
    var ready = (devices || []).filter(function (d) { return d.state === 'device'; });
    return ready.filter(function (d) { return d.heldBy; })[0] || ready[0] || null;
  }

  function nameOf(device) {
    return device.model ? device.model.replace(/_/g, '-') + ' (' + device.serial + ')' : device.serial;
  }

  // What to say when no device is ready to use. A phone whose USB link kept
  // dropping read as "No device connected" while the owner looked at it
  // plugged in (2026-11-26): say which device is there but not usable and
  // why, or which one was here and when it went.
  var lastSeen = null;
  function nothingReadyText(devices) {
    var list = devices || [];
    var waiting = list.filter(function (d) { return d.state === 'unauthorized'; })[0];
    if (waiting) return nameOf(waiting) + ' is plugged in but has not allowed USB debugging: unlock it and tap Allow.';
    var stuck = list.filter(function (d) { return d.state === 'offline'; })[0];
    if (stuck) return nameOf(stuck) + ' is plugged in but not answering: unplug it and plug it back in.';
    if (lastSeen) {
      var at = new Date(lastSeen.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      return lastSeen.name + ' dropped off at ' + at + '. Check the cable, and the phone for an "Allow USB debugging?" prompt.';
    }
    return 'No device connected.';
  }

  function devicesUrl(serial) {
    return '/api/android/devices' + (serial ? '?view=' + encodeURIComponent(serial) : '');
  }

  // One chat's agent drives a device at a time (src/android/device-hold.ts):
  // say whose it is, so a second chat's "device is busy" has an answer.
  function holderLabel(heldBy) {
    if (!heldBy || !heldBy.sessionId) return '';
    var here = '';
    try { here = (typeof activeChat !== 'undefined' && activeChat && activeChat.id) || ''; } catch (e) { here = ''; }
    return heldBy.sessionId === here ? ' · this chat’s agent is using it' : ' · in use by ' + heldBy.title;
  }

  async function refreshStatus() {
    try {
      var asked = currentSerial;
      var data = await api(devicesUrl(asked));
      var device = deviceToShow(data.devices);
      if (device) {
        currentSerial = device.serial;
        // An emulator this app stopped did not drop off; only a phone is remembered.
        lastSeen = device.serial.indexOf('emulator-') === 0 ? null : { name: nameOf(device), at: Date.now() };
        setStatus((device.model ? device.serial + ' (' + device.model + ')' : device.serial) + holderLabel(device.heldBy));
        setButtons(device.serial);
        // The device changed (or this is the first look): start its feed now,
        // not at the next poll.
        if (device.serial !== asked) api(devicesUrl(device.serial)).catch(function () {});
      } else {
        currentSerial = null;
        setStatus(starting ? STARTING_TEXT : nothingReadyText(data.devices));
        setButtons(null);
      }
    } catch (e) {
      setStatus('Status check failed: ' + e.message);
    }
  }

  // The route runs the agent's own start_emulator (the default AVD, the same
  // SDK checks) and starts the new device's feed; the next status read then
  // shows it and points the canvas at it.
  var STARTING_TEXT = 'Starting emulator (first boot can take a minute)...';
  async function start() {
    if (starting) return;
    starting = true;
    setStatus(STARTING_TEXT);
    setButtons(null);
    var failed = null;
    try {
      await api('/api/android/emulator/start', {});
    } catch (e) {
      failed = e.message;
    }
    starting = false;
    await refreshStatus();
    if (failed) setStatus('Failed to start: ' + failed);
  }

  async function stop() {
    if (!currentSerial) return;
    setStatus('Stopping...');
    try {
      await api('/api/android/emulator/stop', { serial: currentSerial });
    } catch (e) {
      setStatus('Failed to stop: ' + e.message);
      return;
    }
    await refreshStatus();
  }

  // A hand on the mirrored screen (android-view-client.js) or the toolbar's
  // Back/Home/Recents: one of the agent's own input actions, on the device shown.
  function input(action, args) {
    if (!currentSerial) return;
    var body = Object.assign({ action: action, device: currentSerial }, args || {});
    api('/api/android/input', body).catch(function (e) { setStatus('Input failed: ' + e.message); });
  }

  function key(name) { input('key_event', { key: name }); }

  function onTabShown() {
    if (!viewDetach && typeof attachAndroidView === 'function') {
      viewDetach = attachAndroidView(document.getElementById('android-view-canvas'), function () { return currentSerial; }, input);
    }
    refreshStatus();
    if (!pollTimer) pollTimer = setInterval(refreshStatus, POLL_MS);
  }

  function onTabHidden() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  // The agent of the chat on screen used the android tool: bring the tab up so
  // its work on the device is visible. Once per chat: a user who closes the tab
  // has said they do not want it, and the next tap must not bring it back.
  var surfacedFor = {};
  function onChatEvent(sessionId, _entry, ev) {
    if (!ev || ev.type !== 'tool_start' || ev.toolName !== 'android') return;
    var here = '';
    try { here = (typeof activeChat !== 'undefined' && activeChat && activeChat.id) || ''; } catch (e) { here = ''; }
    if (!here || sessionId !== here || surfacedFor[sessionId]) return;
    surfacedFor[sessionId] = true;
    if (typeof agentFeedsOpen !== 'undefined' && !agentFeedsOpen && typeof toggleAgentFeeds === 'function') toggleAgentFeeds();
    if (typeof switchSidePanelTab === 'function' && (typeof sidePanelTab === 'undefined' || sidePanelTab !== 'android')) switchSidePanelTab('android');
  }
  if (window.ChatStreamStore && typeof ChatStreamStore.subscribeAll === 'function') ChatStreamStore.subscribeAll(onChatEvent);

  window.laxAndroidTab = { onTabShown: onTabShown, onTabHidden: onTabHidden, start: start, stop: stop, key: key, input: input, refresh: refreshStatus };
})();
