// ── Chat: "the provider is busy, retrying" on the turn's status line ──
//
// When the model provider refuses or drops a request before any answer
// (overloaded, a 5xx, a rate limit), the server waits and sends it again, and
// says so with a `provider_retry` event: the try it is
// about to make, of how many, and how long until then (`waitMs`). The
// countdown ends `waitMs` after the event reached this page, on this page's
// own clock: the server's clock and the viewer's (a phone, another machine)
// need not agree, so the event's server-time `retryAt` is not read.
// `durable: false` is the model call's own quick retry; `true` is the turn
// parked until the provider is back, which Stop cancels. A rate limit is
// waited until it lifts, which can be hours: its line gives the wait in hours
// and minutes and the time of day it ends, and counts no tries, since none
// are counted out. So is a connection that is down, for up to six hours: its
// line says it waits for the connection. The server says a parked turn's notice again each minute,
// so a chat opened during the wait shows it. The provider and model never
// change.
//
// The notice is transient: the next content, tool call, error, stop or done
// supersedes it, and so does another turn starting. Until then the latest one
// is parked on the store's own entry, the way thinking-phrases.js parks the
// heartbeat, so every re-render of the turn finds it, and it lives and dies
// with the turn's entry with no map of its own; chat-turn-flow.js
// renderTurnNow puts its words on the status line, and the line's 1s tick
// counts down.
//
// Exposes (global): providerRetryText(notice, now). The notice rides the
//   entry as `_providerRetry` (chat-render-artifacts.js hands it to the line).
(function () {
  var FIELD = '_providerRetry';
  // What ends the wait from the user's point of view: the provider answered
  // (text, thinking, a tool call) or the turn ended either way.
  var SUPERSEDED_BY = { stream: 1, reasoning: 1, tool_start: 1, error: 1, stopped: 1, done: 1 };

  function seconds(ms) {
    return Math.max(0, Math.ceil(ms / 1000));
  }

  // "45 s", "12 min", "3 h 29 min": a wait at the size a person reads it.
  function waitText(ms) {
    var s = seconds(ms);
    if (s < 100) return s + ' s';
    var m = Math.round(s / 60);
    if (m < 100) return m + ' min';
    return Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  }

  // "Rate limit reached, trying again in 3 h 29 min (at 6:15 AM). Press Stop
  // to cancel". The time of day is given once the wait is long enough to walk
  // away from.
  function rateLimitText(notice, now) {
    var leftMs = notice.retryAt - now;
    if (leftMs <= 0) return 'Rate limit reached, trying again now';
    var at = leftMs >= 600000
      ? ' (at ' + new Date(notice.retryAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + ')'
      : '';
    return 'Rate limit reached, trying again in ' + waitText(leftMs) + at + '. Press Stop to cancel';
  }

  // "No connection, waiting for it to come back. Trying again in 3 min. Press
  // Stop to cancel": how long the connection stays down is nobody's to say,
  // so the countdown is to the next try.
  function connectionText(notice, now) {
    var leftMs = notice.retryAt - now;
    if (leftMs <= 0) return 'No connection, trying again now';
    return 'No connection, waiting for it to come back. Trying again in ' + waitText(leftMs) + '. Press Stop to cancel';
  }

  // "Provider busy, retrying in 8 s (attempt 2/3)" for the in-call retry;
  // "Provider unavailable, retrying in 30 s (2/3). Press Stop to cancel" for
  // the parked turn. At zero the countdown reads "now" until the provider's
  // answer (or the next notice) replaces the line.
  function providerRetryText(notice, now) {
    if (!notice) return '';
    // A request the provider refused for its images, changed and sent at
    // once: what changed stays on the reply as a notice (chat-stream-reducer.js).
    if (notice.repair) return 'Sending again with its images changed';
    // Waiting for a slot on this machine's GPU (local-runtimes/gpu-slots.ts):
    // no countdown, the wait ends when the call ahead of it does.
    if (notice.reason === 'local_gpu_busy_build') return 'Waiting for the build\'s current model call to finish';
    if (notice.reason === 'local_gpu_busy') return 'Waiting for the local model to finish another reply';
    // Loading, or reading a long conversation: nothing comes back until it is done.
    if (notice.reason === 'local_model_reading') return 'The local model is still reading the conversation';
    if (notice.durable && notice.reason === 'rateLimit') return rateLimitText(notice, now);
    if (notice.durable && notice.reason === 'connection') return connectionText(notice, now);
    var left = seconds(notice.retryAt - now);
    var when = left > 0 ? 'retrying in ' + left + ' s' : 'retrying now';
    if (notice.durable) {
      return 'Provider unavailable, ' + when + ' (' + notice.attempt + '/' + notice.of + '). Press Stop to cancel';
    }
    return 'Provider busy, ' + when + ' (attempt ' + notice.attempt + '/' + notice.of + ')';
  }

  window.providerRetryText = providerRetryText;

  try {
    ChatStreamStore.subscribeAll(function (sessionId, entry, event) {
      if (!entry || !event) return;
      if (event.type === 'provider_retry') {
        var waitMs = Number(event.waitMs);
        entry[FIELD] = {
          attempt: event.attempt,
          of: event.of,
          retryAt: Date.now() + (Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0),
          durable: event.durable === true,
          reason: typeof event.reason === 'string' ? event.reason : '',
          repair: typeof event.repair === 'string' && event.repair ? true : false,
          opId: event.opId || entry.opId || null,
        };
      } else if (SUPERSEDED_BY[event.type]) {
        entry[FIELD] = null;
      } else if (event.type === 'chat_op_started' && entry[FIELD] && entry[FIELD].opId !== event.opId) {
        // Another turn took over this chat: the wait was the old turn's.
        entry[FIELD] = null;
      }
    });
  } catch {}
})();
