// ── Missions — create / edit / run / cancel ──
// New-mission modal, detail-pane edit form, and the per-job action handlers
// wired to the list-row buttons (Run, Stop, Toggle, Clear-error).
// State + list rendering live in cron.js; detail panel in cron-detail.js.

// Provider/model data for the mission model picker, via provider-registry.js —
// the renderer's one reader of /api/providers/registry, so re-opening this
// modal no longer refetches (it used to, on every open).
let MISSION_PROVIDERS = [];
let MISSION_MODELS = {};

async function initMissionModelSelector() {
  const provSel = document.getElementById('new-cron-provider');
  const modelSel = document.getElementById('new-cron-model');
  if (!provSel || !modelSel) return;
  try {
    const reg = await laxProviderRegistry();
    MISSION_PROVIDERS = laxProviderOptions(reg);
    MISSION_MODELS = laxProviderModels(reg);
  } catch { /* leave whatever we had; the empty "default" option still works */ }
  // Leading blank = "use my chat default" — keeps the model optional.
  provSel.innerHTML = '<option value="">Default</option>' +
    MISSION_PROVIDERS.map(p => `<option value="${p.value}">${p.label}</option>`).join('');
  provSel.value = '';
  populateMissionModels('');
}

function populateMissionModels(provider) {
  const modelSel = document.getElementById('new-cron-model');
  if (!modelSel) return;
  const models = provider ? (MISSION_MODELS[provider] || []) : [];
  if (models.length) {
    modelSel.innerHTML = models.map(m => `<option value="${m}">${m}</option>`).join('');
    modelSel.disabled = false;
  } else {
    modelSel.innerHTML = '<option value="">default</option>';
    modelSel.disabled = true;
  }
}

// The mission's image engine: the same two buttons Settings → Media uses, plus
// "Use the default" (an empty engine = the Settings → Media pick).
function pickMissionImageEngine(groupId, engine) {
  const group = document.getElementById(groupId);
  if (!group) return;
  group.dataset.engine = engine;
  group.querySelectorAll('.seg-btn').forEach(b => {
    const on = b.dataset.engine === engine;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
function missionImageEngine(groupId) {
  return document.getElementById(groupId)?.dataset.engine || '';
}

function openMissionModal() {
  const o = document.getElementById('mission-modal-overlay'); if (!o) return;
  o.classList.add('visible');
  initMissionModelSelector();
  pickMissionImageEngine('new-cron-image-engine', '');
  const signedIn = document.getElementById('new-cron-signed-in-browser');
  if (signedIn) signedIn.checked = false;
  mountCronSecretPlan('new-cron-keys', []);
  // Mount the schedule picker fresh each open (defaults to this device's zone,
  // Daily mode). The picker owns schedule + timezone end-to-end.
  SchedulePicker.mount(document.getElementById('new-cron-sched-picker'), {});
  setTimeout(() => document.getElementById('new-cron-name')?.focus(), 50);
}
function closeMissionModal() { document.getElementById('mission-modal-overlay')?.classList.remove('visible'); }

async function addCronJob() {
  const name = document.getElementById('new-cron-name').value.trim();
  const prompt = document.getElementById('new-cron-prompt').value.trim();
  if (!name || !prompt) {
    alert('Name and instructions are both required.');
    return;
  }
  // Off while the request runs: resolving a typed schedule can take seconds, and
  // a second click would send the mission twice.
  const createBtn = document.querySelector('#mission-modal-overlay .action-btn.primary');
  if (createBtn) createBtn.disabled = true;
  try {
    // Resolve the schedule from the picker — this is where a "Type it" phrase
    // gets translated to a real cron (server-side, LLM-on-save) and validated.
    const sched = await SchedulePicker.resolve(document.getElementById('new-cron-sched-picker'));
    if (!sched.ok) { alert(sched.error || 'Please set a valid schedule.'); return; }
    const provider = document.getElementById('new-cron-provider')?.value || '';
    const model = (provider && document.getElementById('new-cron-model')?.value) || '';
    const profile = document.querySelector('#new-cron-profile input:checked')?.value || '';
    const imageEngine = missionImageEngine('new-cron-image-engine');
    const body = { name, schedule: sched.schedule, prompt };
    if (provider) body.provider = provider;
    if (model) body.model = model;
    if (profile) body.profile = profile;
    if (sched.tz) body.tz = sched.tz;
    if (imageEngine) body.imageEngine = imageEngine;
    if (document.getElementById('new-cron-signed-in-browser')?.checked) body.useSignedInBrowser = true;
    const secretPlan = cronSecretPlanOf('new-cron-keys');
    if (secretPlan.length) body.secretPlan = secretPlan;
    const data = await apiPost('/api/cron', body);
    if (data.error) throw new Error(data.error);
    if (data.ok && data.job) {
      cronJobs.push(data.job);
      document.getElementById('new-cron-name').value = '';
      document.getElementById('new-cron-prompt').value = '';
      closeMissionModal();
      renderCronList();
      selectCronJob(data.job.id);
    }
  } catch (e) {
    alert('Failed to create mission: ' + e.message);
  } finally {
    if (createBtn) createBtn.disabled = false;
  }
}

// A missions frame, or the user, can close the open mission or open another
// while a request is out: each action holds its mission's id from the start.
async function toggleCronJob() {
  if (!selectedJob) return;
  const id = selectedJob.id;
  try {
    const data = await apiPost('/api/cron/' + id + '/toggle', {});
    if (data.error) throw new Error(data.error);
    if (data.ok && data.job) {
      await loadCronJobs();
      if (selectedJob?.id !== id) return;
      selectedJob = cronJobs.find(j => j.id === id) || null;
      renderCronList();
      renderCronDetail();
    }
  } catch (e) { alert('Failed: ' + e.message); }
}

async function deleteCronJob() {
  if (!selectedJob || !confirm(`Delete "${selectedJob.name}"?`)) return;
  const id = selectedJob.id;
  try {
    const res = await fetch(API + '/api/cron/' + id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + AUTH_TOKEN } });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    cronJobs = cronJobs.filter(j => j.id !== id);
    if (!selectedJob || selectedJob.id === id) backToMissionsList();
    renderCronList();
  } catch (e) { alert('Failed: ' + e.message); }
}

async function clearCronSignIns() {
  if (!selectedJob) return;
  if (!confirm(`Clear the sign-ins of "${selectedJob.name}"?\n\nIt keeps running on schedule, signed out of every site it had signed in to. Your own signed-in browser is not touched.`)) return;
  try {
    const data = await apiPost('/api/cron/' + selectedJob.id + '/clear-sign-ins', {});
    if (data && data.error) throw new Error(data.error);
    const btn = document.getElementById('cron-clear-sign-ins-btn');
    if (btn) {
      btn.textContent = 'Sign-ins cleared';
      btn.disabled = true;
      setTimeout(() => { btn.textContent = 'Clear sign-ins'; btn.disabled = false; }, 2500);
    }
  } catch (e) { alert('Failed to clear sign-ins: ' + e.message); }
}

function editCronJob() {
  if (!selectedJob) return;
  document.getElementById('cron-edit-name').value = selectedJob.name || '';
  document.getElementById('cron-edit-prompt').value = selectedJob.prompt || '';
  // Mount the picker pre-filled from the job's existing schedule + tz. The
  // picker reverse-maps a cron/interval back into the right mode (Daily/Weekly/
  // Interval) when it can, falling back to "Type it" for complex expressions.
  SchedulePicker.mount(document.getElementById('cron-edit-sched-picker'), { schedule: selectedJob.schedule, tz: selectedJob.tz || '' });
  pickMissionImageEngine('cron-edit-image-engine', selectedJob.imageEngine || '');
  const signedIn = document.getElementById('cron-edit-signed-in-browser');
  if (signedIn) signedIn.checked = selectedJob.useSignedInBrowser === true;
  mountCronSecretPlan('cron-edit-keys', selectedJob.secretPlan || []);
  document.getElementById('cron-edit-form').style.display = '';
  document.getElementById('cron-default-actions').style.display = 'none';
  const promptEl = document.getElementById('cron-detail-prompt');
  if (promptEl) promptEl.style.display = 'none';
}

function cancelCronEdit() {
  document.getElementById('cron-edit-form').style.display = 'none';
  document.getElementById('cron-default-actions').style.display = '';
  const promptEl = document.getElementById('cron-detail-prompt');
  if (promptEl) promptEl.style.display = '';
}

async function saveCronJobEdits() {
  if (!selectedJob) return;
  const id = selectedJob.id;
  const name = document.getElementById('cron-edit-name').value.trim();
  const prompt = document.getElementById('cron-edit-prompt').value.trim();
  if (!name || !prompt) {
    alert('Name and instructions are both required.');
    return;
  }
  // Read before the wait below: the form can be showing another mission after it.
  const imageEngine = missionImageEngine('cron-edit-image-engine');
  const useSignedInBrowser = document.getElementById('cron-edit-signed-in-browser')?.checked === true;
  const secretPlan = cronSecretPlanOf('cron-edit-keys');
  const sched = await SchedulePicker.resolve(document.getElementById('cron-edit-sched-picker'));
  if (!sched.ok) { alert(sched.error || 'Please set a valid schedule.'); return; }
  // Always send tz (even "") so editing a job can CLEAR a timezone back to
  // server local — the server treats an empty tz as "use server local time".
  // Likewise an empty imageEngine clears back to the Settings → Media default
  // and useSignedInBrowser:false takes the mission off the user's logins; an
  // empty secretPlan takes every key off it.
  try {
    const res = await fetch(API + '/api/cron/' + id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + AUTH_TOKEN },
      body: JSON.stringify({
        name, schedule: sched.schedule, prompt, tz: sched.tz || '',
        imageEngine, useSignedInBrowser, secretPlan,
      }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (data.job) {
      await loadCronJobs();
      if (selectedJob && selectedJob.id !== id) return;
      if (selectedJob) selectedJob = cronJobs.find(j => j.id === id) || null;
      cancelCronEdit();
      renderCronList();
      renderCronDetail();
    }
  } catch (e) { alert('Save failed: ' + e.message); }
}

async function runCronJobNow() {
  if (!selectedJob) return;
  const id = selectedJob.id;
  try {
    const data = await apiPost('/api/cron/' + id + '/run', {});
    if (data.error) throw new Error(data.error);
    if (selectedJob?.id !== id) return;
    selectedJob.lastRun = new Date().toISOString();
    renderCronDetail();
    startCronStatusPolling();
  } catch (e) { alert('Failed: ' + e.message); }
}

async function refreshSelectedCronJob() {
  if (!selectedJob) return;
  const id = selectedJob.id;
  await loadCronJobs();
  if (selectedJob?.id !== id) return;
  selectedJob = cronJobs.find(j => j.id === id) || null;
  if (!selectedJob) { backToMissionsList(); return; }
  renderCronDetail();
}

async function toggleCronById(id) {
  try {
    const data = await apiPost('/api/cron/' + id + '/toggle', {});
    if (data.error) throw new Error(data.error);
    if (data && data.ok) { await loadCronJobs(); if (selectedJob && selectedJob.id === id) refreshSelectedCronJob(); }
  } catch (e) { alert('Failed: ' + e.message); }
}

async function runCronById(id) {
  try {
    const data = await apiPost('/api/cron/' + id + '/run', {});
    setTimeout(() => loadCronJobs(), 800);
    if (data.error) throw new Error(data.error);
    if (selectedJob && selectedJob.id === id) startCronStatusPolling();
  } catch (e) { alert('Failed: ' + e.message); }
}

async function cancelCronRun() {
  if (!selectedJob) return;
  return cancelCronRunById(selectedJob.id);
}

async function cancelCronRunById(id) {
  // Idempotent — repeated clicks while the abort propagates are no-ops.
  // Without this guard the user mashes the button (because nothing visible
  // changes for 5-30s while the agent loop checks its abort signal between
  // iterations) and queues up redundant POSTs.
  if (cronStopping.has(id)) return;
  cronStopping.add(id);
  // Immediate visual feedback BEFORE the network call so the click feels
  // landed even if the server takes a moment to respond.
  if (selectedJob && selectedJob.id === id) applyCronRunButtonState(selectedJob);
  renderCronList();
  try {
    const data = await apiPost('/api/cron/' + id + '/cancel', {});
    if (data && !data.cancelled) {
      // Server didn't find an in-flight run — clear stopping state so the
      // button corrects immediately rather than waiting for the next poll.
      cronStopping.delete(id);
      await loadCronJobs();
      if (selectedJob && selectedJob.id === id) refreshSelectedCronJob();
      renderCronList();
      if (data.error) throw new Error(data.error);
    }
  } catch (e) {
    cronStopping.delete(id);
    if (selectedJob && selectedJob.id === id) applyCronRunButtonState(selectedJob);
    renderCronList();
    alert('Cancel failed: ' + e.message);
  }
}

async function clearCronError() {
  if (!selectedJob) return;
  return clearCronErrorById(selectedJob.id);
}

async function clearCronErrorById(id) {
  try {
    const data = await apiPost('/api/cron/' + id + '/clear-error', {});
    await loadCronJobs();
    if (selectedJob && selectedJob.id === id) refreshSelectedCronJob();
    if (data.error) throw new Error(data.error);
  } catch (e) { alert('Failed: ' + e.message); }
}
