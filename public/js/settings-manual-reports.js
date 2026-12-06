(() => {
  const field = (suffix) => document.getElementById('manual-reports-' + suffix);
  const enabled = field('enabled');
  if (!enabled) return;
  const events = field('event');
  const alarm = field('alarm');
  const preview = field('preview');
  const panel = field('draft');
  const send = field('send');
  const status = field('status');
  let draftId = null;
  let revision = 0;

  function clearPreview() {
    revision++;
    draftId = null;
    panel.hidden = true;
    send.disabled = true;
    field('body').value = '';
  }

  async function request(path = '', body) {
    const response = await apiFetch('/api/manual-reports' + path, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Manual reports are unavailable.');
    return data;
  }

  function selectEvent() {
    clearPreview();
    alarm.checked = false;
    field('alarm-label').hidden = events.selectedOptions[0]?.dataset.outcome !== 'blocked';
  }

  function render(data) {
    enabled.checked = data.enabled;
    field('controls').hidden = !data.enabled;
    field('refresh').disabled = !data.enabled;
    events.replaceChildren();
    for (const event of data.recent) {
      const option = document.createElement('option');
      option.value = event.id;
      option.dataset.outcome = event.outcome;
      option.textContent = [event.tool || event.component, event.outcome, event.gate, event.model || 'model unavailable'].filter(Boolean).join(' · ');
      events.append(option);
    }
    preview.disabled = !events.options.length;
    selectEvent();
    status.textContent = !data.enabled ? '' : !events.options.length
      ? 'No recent reportable events.'
      : !data.destination ? 'You can preview reports. Sending requires a configured HTTPS recipient and network access.' : '';
  }

  async function refresh(body) {
    clearPreview();
    const current = revision;
    enabled.disabled = true;
    try {
      const data = await request('', body);
      if (current === revision) render(data);
    } catch (error) {
      if (current === revision) {
        enabled.checked = !field('controls').hidden;
        status.textContent = error.message;
      }
    } finally { enabled.disabled = false; }
  }

  enabled.addEventListener('change', () => refresh({ enabled: enabled.checked }));
  field('refresh').addEventListener('click', () => refresh());
  events.addEventListener('change', selectEvent);
  alarm.addEventListener('change', clearPreview);
  preview.addEventListener('click', async () => {
    clearPreview();
    const current = revision;
    try {
      const draft = await request('/preview', { eventId: events.value, possibleFalseAlarm: alarm.checked });
      if (current !== revision) return;
      draftId = draft.draftId;
      field('body').value = draft.body;
      field('destination').textContent = draft.destination ? 'Recipient: ' + draft.destination : 'No report recipient available.';
      panel.hidden = false;
      send.disabled = !draftId;
    } catch (error) { if (current === revision) status.textContent = error.message; }
  });
  send.addEventListener('click', async () => {
    if (!draftId) return;
    const id = draftId;
    clearPreview();
    try {
      await request('/send', { draftId: id });
      status.textContent = 'Report sent.';
    } catch (error) { status.textContent = error.message; }
  });

  window.refreshManualReports = refresh;
  refresh();
})();
