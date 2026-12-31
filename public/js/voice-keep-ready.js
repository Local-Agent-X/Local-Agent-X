// "Keep voice ready" switch in Settings > Media → Voice System (src/voice/keep-ready.ts).
// Unset, the machine decides (on when the GPU, or memory on CPU, has room);
// the line under the switch says which and why. Flipping it saves
// voiceKeepReady, and the server loads or frees the models at once.

async function loadVoiceKeepReady() {
  const el = document.getElementById('cfg-toggle-voice-keep-ready');
  const desc = document.getElementById('voice-keep-ready-why');
  if (!el) return;
  try {
    const d = typeof apiJson === 'function'
      ? await apiJson('/api/voices/keep-ready')
      : await (await fetch('/api/voices/keep-ready')).json();
    el.classList.toggle('on', !!d.on);
    el.setAttribute('aria-checked', String(!!d.on));
    if (desc) {
      const where = d.holds === 'gpu' ? 'GPU memory' : 'system memory';
      desc.textContent = d.auto
        ? `Automatic: ${d.on ? 'on' : 'off'} for this machine (${d.reason}). Uses ${where} while on.`
        : `You turned this ${d.on ? 'on' : 'off'}. Uses ${where} while on.`;
    }
  } catch (e) {
    if (desc) desc.textContent = '';
    console.warn('[voice-keep-ready] status failed:', e?.message || e);
  }
}

async function onVoiceKeepReadyToggle(el) {
  const on = !el.classList.contains('on');
  el.classList.toggle('on', on);
  el.setAttribute('aria-checked', String(on));
  try {
    if (typeof apiPost === 'function') await apiPost('/api/settings', { voiceKeepReady: on });
    else await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voiceKeepReady: on }) });
  } catch (e) { console.warn('[voice-keep-ready] save failed:', e?.message || e); }
  await loadVoiceKeepReady();
}

window.onVoiceKeepReadyToggle = onVoiceKeepReadyToggle;
window.loadVoiceKeepReady = loadVoiceKeepReady;
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loadVoiceKeepReady);
else loadVoiceKeepReady();
