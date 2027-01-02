// ── A restart waits for running work ──
// Restarting cuts off any chat turn, build, agent or background command still
// going: they pick up again from their last saved step, but the step in flight
// is lost. So before the Restart button restarts, it asks the server what is
// running (/api/updates/running-work, src/update-restart-gate.ts, the same
// rule the agent's own restart follows). While anything is, it waits and says
// so in the banner and in Settings → HQ → Updates, with "Restart now" for someone
// who wants it anyway, and Cancel. An update being installed holds it too, and
// then there is no "Restart now": cut off, the install is undone. update-banner.js calls laxWaitForRunningWork().

var _laxRestartWait = null;
const LAX_RESTART_POLL_MS = 5000;

async function laxRunningWork() {
  try {
    const res = await apiFetch('/api/updates/running-work');
    return res.ok ? await res.json() : null;
  } catch (e) {
    return null;
  }
}

// An answer the server could not give does not hold a restart the user asked for.
function laxWorkIdle(work) {
  return !work || (!work.tasks && !work.commands && !work.installing);
}

function laxRunningWorkText(work) {
  const parts = [];
  if (work.tasks) parts.push(`${work.tasks} running task${work.tasks === 1 ? '' : 's'}`);
  if (work.commands) parts.push(`${work.commands} background command${work.commands === 1 ? '' : 's'}`);
  if (work.installing) parts.push('an update being installed');
  return parts.join(' and ');
}

function laxRestartWaitMarkup(buttonClass) {
  const work = _laxRestartWait ? _laxRestartWait.work : null;
  const now = work ? ` (now: ${esc(laxRunningWorkText(work))})` : '';
  return `<strong>Restarting once nothing is running${now}, so no work is cut off.</strong> `
    + (work && work.installing ? '' : `<button class="${buttonClass}" onclick="laxRestartNow()">Restart now</button> `)
    + `<button class="${buttonClass}" onclick="laxCancelRestartWait()" style="opacity:.75">Cancel</button>`;
}

function laxShowRestartWait() {
  const banner = document.getElementById('update-banner');
  if (banner) {
    banner.style.display = '';
    banner.className = 'visible';
    banner.innerHTML = `<span class="update-msg">${laxRestartWaitMarkup('update-btn')}</span>`;
  }
  const status = document.getElementById('settings-update-status');
  if (status) {
    status.style.color = 'var(--accent)';
    status.innerHTML = laxRestartWaitMarkup('action-btn primary');
  }
}

/** Resolves true once nothing is running, 'forced' when the user picks "Restart
 *  now", false on Cancel. Resolves at once when nothing is running. */
async function laxWaitForRunningWork() {
  const work = await laxRunningWork();
  if (laxWorkIdle(work)) return true;
  if (_laxRestartWait) return false; // one wait at a time: the first click is already waiting
  const banner = document.getElementById('update-banner');
  const status = document.getElementById('settings-update-status');
  return new Promise(resolve => {
    _laxRestartWait = {
      work, resolve, timer: null,
      before: { banner: banner ? { html: banner.innerHTML, display: banner.style.display, className: banner.className } : null, status: status ? status.innerHTML : null },
    };
    laxShowRestartWait();
    const tick = async () => {
      if (!_laxRestartWait) return;
      const now = await laxRunningWork();
      if (!_laxRestartWait) return;
      if (laxWorkIdle(now)) return laxEndRestartWait(true);
      _laxRestartWait.work = now;
      laxShowRestartWait();
      _laxRestartWait.timer = setTimeout(tick, LAX_RESTART_POLL_MS);
    };
    _laxRestartWait.timer = setTimeout(tick, LAX_RESTART_POLL_MS);
  });
}

function laxEndRestartWait(restart) {
  const wait = _laxRestartWait;
  if (!wait) return;
  clearTimeout(wait.timer);
  _laxRestartWait = null;
  const banner = document.getElementById('update-banner');
  if (banner && wait.before.banner) {
    // A banner the user had dismissed was only shown for the wait.
    banner.style.display = wait.before.banner.display;
    banner.className = wait.before.banner.className;
  }
  if (!restart) {
    // Put back what the banner and Settings said before the click.
    if (banner && wait.before.banner) banner.innerHTML = wait.before.banner.html;
    const status = document.getElementById('settings-update-status');
    if (status && wait.before.status !== null) status.innerHTML = wait.before.status;
  }
  wait.resolve(restart);
}

// Asks again first: an install may have started since the banner was drawn.
async function laxRestartNow() {
  const now = await laxRunningWork();
  if (!_laxRestartWait) return;
  if (!now || !now.installing) return laxEndRestartWait('forced');
  _laxRestartWait.work = now;
  laxShowRestartWait();
}
function laxCancelRestartWait() { laxEndRestartWait(false); }
