// Drive mode's ears: the orb page's mic, streamed to the server's speech-to-
// text the way dictation streams it (/ws/voice in dictate mode, which runs
// recognition only, never a reply or speech). The server cuts the stream at
// each pause and sends the sentence back as a `final`, with `partial`s while
// the words are still coming; the caller decides what a sentence does.

const WORKLET = '/js/voice/mic-capture-worklet.js?v=vb2';

/** What a voice-socket message means for the orb, or null for one it ignores. */
export function voiceEvent(msg) {
  if (!msg || typeof msg.type !== 'string') return null;
  switch (msg.type) {
    case 'vad_speech_start': return { kind: 'speaking' };
    case 'vad_speech_end': return { kind: 'paused' };
    // An emptied partial is the server dropping what it heard (too quiet to be
    // the user, too short, only noise: turn-runner.ts discardUtterance).
    case 'partial': return msg.text ? { kind: 'partial', text: String(msg.text) } : { kind: 'dropped' };
    case 'final': {
      const text = String(msg.text || '').trim();
      return text ? { kind: 'final', text } : null;
    }
    case 'voice_error': case 'stt_error': case 'whisper_error': case 'error':
      return { kind: 'error', message: String(msg.message || msg.error || 'speech recognition failed') };
    default: return null;
  }
}

/** "Stop" said on its own: stop the turn now, like the pill's stop button,
 *  instead of waiting for the agent's next step to read it. */
export function isStopCommand(text) {
  return /^(stop|stop it|stop now|cancel|halt)$/i.test(String(text || '').trim().replace(/[.!,]+$/g, '').trim());
}

function openSocket(token, sessionId) {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/voice?token=${encodeURIComponent(token)}`);
  ws.binaryType = 'arraybuffer';
  return new Promise((resolve, reject) => {
    ws.onopen = () => {
      // A session id of its own, so the orb's listening never shares state
      // with a voice conversation open in the main window. Not `drive-…`:
      // that prefix is the drive chat itself (src/drive-mode/). `vocabulary`:
      // the listener expects the names of the apps and windows on screen.
      ws.send(JSON.stringify({ type: 'hello', sessionId: `orb-ears-${sessionId}-${Date.now()}`, mode: 'dictate', vocabulary: 'handler' }));
      resolve(ws);
    };
    ws.onerror = () => reject(new Error('could not reach speech recognition'));
  });
}

/**
 * Start listening. `on(event)` gets each voiceEvent; `sphere` (optional) is
 * the voice orb, which follows the mic's level. Returns { setMuted, stop }.
 */
export async function startListening({ token, sessionId, on, sphere }) {
  const desktop = window.desktop;
  if (desktop && desktop.requestMediaAccess && !(await desktop.requestMediaAccess('microphone'))) {
    throw new Error('microphone access is off for Agent X');
  }
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  const ctx = new AudioContext();
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  await ctx.audioWorklet.addModule(WORKLET);
  const ws = await openSocket(token, sessionId);
  let stopped = false;
  ws.onmessage = (m) => {
    if (typeof m.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(m.data); } catch { return; }
    const ev = voiceEvent(msg);
    if (ev) on(ev);
  };
  ws.onclose = () => { if (!stopped) on({ kind: 'error', message: 'speech recognition disconnected' }); };

  const source = ctx.createMediaStreamSource(mic);
  const node = new AudioWorkletNode(ctx, 'mic-capture');
  node.port.onmessage = (e) => {
    if (e.data && e.data.type === 'pcm' && ws.readyState === WebSocket.OPEN) ws.send(e.data.pcm);
  };
  source.connect(node);
  node.port.postMessage({ cmd: 'start' });
  if (sphere && typeof sphere.attachMicAnalyser === 'function') {
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    sphere.attachMicAnalyser(analyser);
  }

  return {
    // Muted, the mic stays open but nothing is sent: unmuting is instant.
    setMuted(muted) {
      node.port.postMessage({ cmd: muted ? 'stop' : 'start' });
      for (const t of mic.getAudioTracks()) t.enabled = !muted;
    },
    stop() {
      stopped = true;
      try { node.port.postMessage({ cmd: 'stop' }); } catch {}
      try { ws.close(); } catch {}
      for (const t of mic.getTracks()) t.stop();
      ctx.close().catch(() => {});
    },
  };
}
