// ── Settings: WhatsApp Bridge ──
//
// QR-pair / status / connect / disconnect / reset for the WhatsApp bridge.
// Backend lives in src/whatsapp-bridge/. Its controls sit in the channel
// panel (settings-channels.js), which shows the state this reports. Polls
// /api/whatsapp/status every 3s while connecting (auto-stops after 2min so
// a stuck "scan QR" page doesn't burn a request loop forever).
//
// Extracted from settings.js.
//
// External deps from shared.js:
//   apiJson, apiPost, AUTH_TOKEN

let _waPollTimer = null;

/** What the Communication list shows for WhatsApp (settings-channels.js). */
function waView(d) {
  if (d.state === 'connected') return { tone: 'on', label: 'Connected', detail: (d.phone ? '+' + d.phone + ' · ' : '') + 'replies in your own chat' };
  if (d.state === 'qr') return { tone: 'warn', label: 'Scan to link', detail: 'WhatsApp → Linked devices → Link a device' };
  if (d.state === 'disconnected') {
    if (d.error) return { tone: 'bad', label: 'Stopped', detail: d.error };
    return d.hasSavedSession ? { tone: 'off', label: 'Off', detail: 'Phone linked: connect to resume' } : { tone: 'setup', label: 'Set up', detail: '' };
  }
  return { tone: 'busy', label: 'Connecting…', detail: 'Reaching WhatsApp' };
}

async function waCheckStatus() {
  try {
    const d = await apiJson('/api/whatsapp/status');
    const qrBox = document.getElementById('wa-qr-box');
    const connectBtn = document.getElementById('wa-connect-btn');
    const disconnectBtn = document.getElementById('wa-disconnect-btn');
    const resetBtn = document.getElementById('wa-reset-btn');
    const errorEl = document.getElementById('wa-error');
    if (!connectBtn) return d;
    const showQr = d.state === 'qr' && !!d.qrImageUrl;
    if (showQr) document.getElementById('wa-qr-img').src = d.qrImageUrl;
    qrBox.hidden = !showQr;
    connectBtn.hidden = d.state !== 'disconnected';
    disconnectBtn.hidden = d.state === 'disconnected';
    resetBtn.hidden = !d.hasSavedSession;
    errorEl.textContent = d.state === 'disconnected' && d.error ? d.error : '';
    errorEl.hidden = !errorEl.textContent;
    window.laxChannels?.update('whatsapp', waView(d));
    if (d.state === 'connected' || d.state === 'disconnected') waStopPoll(); else waStartPoll();
    return d;
  } catch (e) {
    waStopPoll();
    return null;
  }
}

function waStartPoll() {
  if (_waPollTimer) return;
  _waPollTimer = setInterval(waCheckStatus, 3000);
  setTimeout(() => waStopPoll(), 120000);
}
function waStopPoll() {
  if (_waPollTimer) { clearInterval(_waPollTimer); _waPollTimer = null; }
}

async function waConnect() {
  const btn = document.getElementById('wa-connect-btn');
  if (btn) { btn.textContent = 'Connecting…'; btn.disabled = true; }
  try {
    await apiPost('/api/whatsapp/connect', {});
    waStartPoll();
    await waCheckStatus();
  } catch (e) {
    console.error('WhatsApp connect failed:', e);
  }
  if (btn) { btn.textContent = 'Connect'; btn.disabled = false; }
}

async function waDisconnect() {
  if (!confirm('Disconnect WhatsApp?')) return;
  try { await apiPost('/api/whatsapp/disconnect', {}); }
  catch (e) { console.error('WhatsApp disconnect failed:', e); }
  await waCheckStatus();
}

async function waReset() {
  if (!confirm('Unlink this phone? You will need to scan a QR code again to use WhatsApp.')) return;
  try {
    console.log('[wa] Resetting...');
    await apiPost('/api/whatsapp/reset', {});
    console.log('[wa] Reset done');
  } catch (e) {
    console.error('[wa] Reset failed:', e);
  }
  await waCheckStatus();
}

// Browser-console debug helper. Posts /api/whatsapp/connect and dumps the
// raw response — used when waConnect's UI side hides what came back.
async function waTestConnect() {
  console.log('[wa] Testing connect...');
  try {
    const r = await fetch('/api/whatsapp/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + AUTH_TOKEN },
      body: '{}',
    });
    console.log('[wa] Response status:', r.status);
    const d = await r.json();
    console.log('[wa] Response:', d);
  } catch (e) {
    console.error('[wa] Failed:', e);
  }
}
