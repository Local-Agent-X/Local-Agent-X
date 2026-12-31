// ── Update progress bar ──
// One bar for the boot banner and Settings → HQ → Updates: it reads
// GET /api/updates/progress (src/update-progress.ts), which reports the step
// an update is on and how far it has got. Shown while an install runs; a
// background preparation never puts it in front of the user.

// How far the current run has been drawn, kept across redraws. A banner
// re-render or a second watcher (Settings beside the banner) used to start the
// bar at 0 again while the server's run went on; a run's bar now never goes
// backwards. A new run (a retry, or a prepared update replaced by a newer one)
// starts its own bar, and its "Step 1 of N" label says so.
const _laxUpdateBar = { runId: null, percent: 0 };

function shownUpdatePercent(p) {
  const pct = Math.max(0, Math.min(100, Number(p && p.percent) || 0));
  if (!p || p.runId == null) return Math.max(pct, _laxUpdateBar.runId == null ? 0 : _laxUpdateBar.percent);
  if (_laxUpdateBar.runId !== p.runId) { _laxUpdateBar.runId = p.runId; _laxUpdateBar.percent = 0; }
  _laxUpdateBar.percent = Math.max(_laxUpdateBar.percent, pct);
  return _laxUpdateBar.percent;
}

function updateProgressMarkup(p) {
  const pct = Math.round(shownUpdatePercent(p));
  const base = (p && p.label) || 'Updating…';
  const label = p && p.stepNumber && p.stepCount > 1 ? `Step ${p.stepNumber} of ${p.stepCount}: ${base}` : base;
  const notice = p && p.notice ? `<span class="update-progress-notice">${esc(p.notice)}</span>` : '';
  const hint = p && p.hint ? `<span class="update-progress-hint">${esc(p.hint)}</span>` : '';
  return `<span class="update-progress-box">${notice}`
    + `<span class="update-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Update progress">`
    + `<span class="update-progress-label">${esc(label)}</span>`
    + `<span class="update-progress-track"><span class="update-progress-fill" style="width:${pct}%"></span></span>`
    + `<span class="update-progress-pct">${pct}%</span></span>${hint}</span>`;
}

/** Polls the progress once a second into `el` until the returned stop() is called. */
function watchUpdateProgress(el) {
  let stopped = false;
  el.innerHTML = updateProgressMarkup({ percent: 0, label: 'Starting the update…' }); // a run already drawn keeps its percent
  const tick = async () => {
    if (stopped) return;
    try {
      const p = await apiFetch('/api/updates/progress').then(r => r.json());
      if (!stopped && p && p.mode === 'installing') el.innerHTML = updateProgressMarkup(p);
    } catch { /* the next tick tries again; the apply request reports any real failure */ }
    if (!stopped) setTimeout(tick, 1000);
  };
  setTimeout(tick, 300);
  return () => { stopped = true; };
}

/** The banner / Settings line for an available update; says when it is already prepared. */
function updateSummary(u) {
  const what = `v${esc(u.remoteVersion)}${u.remoteCommit ? ' (' + esc(u.remoteCommit) + ')' : ''}${u.releaseNotes ? ' — ' + esc(u.releaseNotes) : ''}`;
  const retry = u.interruptedNotice ? ` <em>${esc(u.interruptedNotice)}</em>` : '';
  return (u.ready ? `Update ready to install: ${what}` : `Update available: ${what}`) + retry;
}

/** The question before an update: a prepared one installs in seconds. */
function updateConfirmText(u) {
  return u && u.ready
    ? 'Install the update? It is already prepared, so this takes a few seconds. You will be asked to relaunch the app to finish.'
    : 'Download and install the latest version? It is built and tested before anything changes; you will be asked to relaunch the app to finish.';
}

window.updateSummary = updateSummary;
window.updateConfirmText = updateConfirmText;
window.updateProgressMarkup = updateProgressMarkup;
window.watchUpdateProgress = watchUpdateProgress;
