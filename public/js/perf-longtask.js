// Renderer freeze diagnostics. Self-contained, defensive: never throws at boot.
// Two independent probes, because they catch different things:
//   1. longtask PerformanceObserver — attributes a >1s task to the chat page
//      vs. a pinned-app iframe (containerType), and gives a rough source.
//   2. event-loop drift watchdog — measures the EXACT freeze duration even
//      when longtask attribution is empty (layout/GC blocks, cross-origin).
// Both write to window.__laxFreezeLog (ring buffer) so a freeze that happens
// while DevTools is closed is still inspectable after the fact.
(function () {
  "use strict";
  if (window.__laxFreezeProbeInstalled) return;
  window.__laxFreezeProbeInstalled = true;

  var LOG = (window.__laxFreezeLog = window.__laxFreezeLog || []);

  // Ship each recorded stall to the server so it lands in server.log next to
  // the backend's own restart/OTA lines — the in-memory ring buffer dies with
  // the window, which kept intermittent freezes unattributable. Batched (one
  // POST per 5s window) and silent on any failure: the probe must never become
  // a source of work itself.
  //
  // The cap is a ROLLING WINDOW, not a session total. A flat per-session cap of
  // 40 went permanently silent once spent: report counts in server.log landed on
  // exact multiples of it (40/80/120 per day), so every freeze after the first
  // ~40 of a window's life went unrecorded — including the ones the user was
  // reporting. A window-scoped cap still bounds the traffic but always has
  // budget for a freeze happening now.
  var REPORT_WINDOW_MS = 10 * 60 * 1000;
  // One stall now yields up to four entries (longtask, freeze, frame, input),
  // so the cap is sized for a burst of several stalls inside one window.
  var REPORT_CAP_PER_WINDOW = 40;
  // Bound on entries held while the server is unreachable. A wedged server is
  // exactly when freezes get recorded, so the queue must survive a failed POST
  // without growing without limit.
  var MAX_PENDING = 50;
  var sentAt = [];
  var pending = [];
  var flushTimer = 0;
  function armFlush(delayMs) {
    if (flushTimer) return;
    flushTimer = setTimeout(flushReports, delayMs);
  }
  function flushReports() {
    flushTimer = 0;
    var batch = pending.splice(0, 10);
    if (!batch.length) return;
    try {
      var tok = (typeof AUTH_TOKEN === "string" && AUTH_TOKEN) ? AUTH_TOKEN : "";
      // No token yet (pre-auth boot): keep the entries rather than burning them.
      if (!tok) { requeue(batch); return; }
      fetch("/api/health/client-freeze", {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
        body: JSON.stringify({ entries: batch }),
      }).then(function (res) {
        // A 5xx from a server that is only just coming back is retryable; a 4xx
        // means this batch will never be accepted, so drop it.
        if (!res || (res.status >= 500 && res.status < 600)) requeue(batch);
        else if (pending.length) armFlush(5000); // a burst left more than one batch
      }).catch(function () { requeue(batch); });
    } catch (e) {
      requeue(batch); // never throw from the probe
    }
  }
  // Put a failed batch back at the FRONT — oldest entries stay oldest — and try
  // again later. Previously the batch was spliced out before the POST and the
  // failure path was empty, so reports were dropped precisely when the server
  // was wedged: the one case the probe exists to capture.
  function requeue(batch) {
    if (!batch || !batch.length) return;
    pending = batch.concat(pending).slice(0, MAX_PENDING);
    armFlush(30000);
  }
  function admitted() {
    var cutoff = Date.now() - REPORT_WINDOW_MS;
    while (sentAt.length && sentAt[0] < cutoff) sentAt.shift();
    if (sentAt.length >= REPORT_CAP_PER_WINDOW) return false;
    sentAt.push(Date.now());
    return true;
  }
  function record(entry) {
    LOG.push(entry);
    if (LOG.length > 100) LOG.shift();
    if (!admitted()) return;
    pending.push(entry);
    if (pending.length > MAX_PENDING) pending.shift();
    armFlush(5000);
  }
  function stamp() {
    try {
      return new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
    } catch (e) {
      return "?";
    }
  }

  // --- Probe 1: longtask observer (attribution: chat page vs. iframe) -------
  try {
    if (typeof PerformanceObserver === "function") {
      var obs = new PerformanceObserver(function (list) {
        var entries = list.getEntries();
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i];
          if (e.duration < 1000) continue;
          var attr = (e.attribution && e.attribution[0]) || {};
          var where = attr.containerType || "window";
          var src = attr.containerSrc || attr.containerName || "";
          var ms = Math.round(e.duration);
          record({ t: stamp(), kind: "longtask", ms: ms, where: where, src: src });
          console.warn(
            "[LONGTASK] " + ms + "ms  in:" + where + (src ? "  src:" + src : "") +
              "  @" + stamp()
          );
        }
      });
      obs.observe({ entryTypes: ["longtask"] });
    } else {
      console.info("[freeze-probe] longtask API unavailable; watchdog only");
    }
  } catch (e) {
    console.info("[freeze-probe] longtask observer failed to install:", e && e.message);
  }

  // --- Probe 2: event-loop drift watchdog (exact freeze duration) -----------
  // A timer scheduled every 1000ms that can't fire on time means the main
  // thread was blocked for the overshoot. Reports total block incl. layout/GC,
  // which longtask sometimes under-reports.
  //
  // Only while the window is VISIBLE. A backgrounded window has its timers
  // clamped to roughly one firing per minute, which this loop cannot tell apart
  // from a 59-second freeze — and it read them as exactly that: 320 of 401
  // recorded "freezes" in server.log were the ~59000ms clamp signature, i.e.
  // the watchdog reporting its own throttling and spending the report budget on
  // it. A tick that spans any hidden time carries no information about blocking,
  // so it is measured and discarded.
  try {
    var TICK = 1000;
    var THRESHOLD = 800; // only report blocks the user would actually feel
    var last = performance.now();
    var hidden = typeof document !== "undefined" && !!document.hidden;
    // A tick straddling an unhide is throttled for part of its span, so latch
    // hidden-ness between ticks rather than only sampling at tick time.
    var sawHidden = hidden;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", function () {
        if (document.hidden) sawHidden = true;
      });
    }
    setInterval(function () {
      var now = performance.now();
      var drift = now - last - TICK;
      last = now;
      var throttled = sawHidden || (typeof document !== "undefined" && !!document.hidden);
      sawHidden = typeof document !== "undefined" && !!document.hidden;
      if (throttled) return;
      if (drift > THRESHOLD) {
        var ms = Math.round(drift);
        record({ t: stamp(), kind: "freeze", ms: ms });
        console.warn("[FREEZE] main thread blocked ~" + ms + "ms  @" + stamp());
      }
    }, TICK);
  } catch (e) {
    console.info("[freeze-probe] watchdog failed to install:", e && e.message);
  }

  // --- Probe 3: long animation frames (WHAT ran during the block) ----------
  // longtask and the watchdog say how long the page was blocked but not by
  // what: every server.log line read "in:window", which left a recurring
  // 5-8 s chat-page stall (clicks and typing in the chat box ignored for
  // 10-20 s) unattributed for months. A long-animation-frame entry names the
  // scripts that ran in the frame — file, function, char position and what
  // invoked them (a socket message, a timer, an event listener) — and how much
  // of the frame was forced style/layout rather than script.
  var FRAME_THRESHOLD = 500;
  function shortSrc(url) {
    if (!url) return "";
    try {
      var u = new URL(url, location.href);
      return u.origin === location.origin ? u.pathname : u.host + u.pathname;
    } catch (e) {
      return String(url).slice(0, 120);
    }
  }
  try {
    if (typeof PerformanceObserver === "function" &&
        (PerformanceObserver.supportedEntryTypes || []).indexOf("long-animation-frame") !== -1) {
      new PerformanceObserver(function (list) {
        var entries = list.getEntries();
        for (var i = 0; i < entries.length; i++) {
          var f = entries[i];
          if (f.duration < FRAME_THRESHOLD) continue;
          var scripts = (f.scripts || []).slice().sort(function (a, b) {
            return b.duration - a.duration;
          }).slice(0, 3).map(function (s) {
            return {
              ms: Math.round(s.duration),
              layoutMs: Math.round(s.forcedStyleAndLayoutDuration || 0),
              invoker: String(s.invoker || "").slice(0, 80),
              type: String(s.invokerType || ""),
              src: shortSrc(s.sourceURL),
              fn: String(s.sourceFunctionName || "").slice(0, 80),
              pos: typeof s.sourceCharPosition === "number" ? s.sourceCharPosition : -1,
            };
          });
          var renderMs = f.renderStart ? Math.round(f.startTime + f.duration - f.renderStart) : 0;
          var entry = {
            t: stamp(), kind: "frame", ms: Math.round(f.duration),
            blockMs: Math.round(f.blockingDuration || 0), renderMs: renderMs, scripts: scripts,
          };
          record(entry);
          console.warn("[LONGFRAME] " + entry.ms + "ms", scripts);
        }
      }).observe({ type: "long-animation-frame", buffered: false });
    }
  } catch (e) {
    console.info("[freeze-probe] long-animation-frame observer failed to install:", e && e.message);
  }

  // --- Probe 4: slow input (a click or key the page took long to handle) ----
  // The direct record of "I clicked the chat box and nothing happened": the
  // input's wait before its handler ran (delayMs, the page was busy) and its
  // total time to the next paint, with the element it landed on. A click that
  // never reaches this page — a native view stacked over the chat — produces
  // no entry here; the desktop app's native-views.log covers that case.
  var INPUT_EVENTS = { pointerdown: 1, mousedown: 1, click: 1, keydown: 1 };
  function describeTarget(el) {
    if (!el || !el.tagName) return el === null ? "(removed)" : "";
    var d = el.tagName.toLowerCase();
    if (el.id) d += "#" + el.id;
    var cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 2) : [];
    if (cls.length && cls[0]) d += "." + cls.join(".");
    return d.slice(0, 80);
  }
  try {
    if (typeof PerformanceObserver === "function" &&
        (PerformanceObserver.supportedEntryTypes || []).indexOf("event") !== -1) {
      new PerformanceObserver(function (list) {
        var entries = list.getEntries();
        for (var i = 0; i < entries.length; i++) {
          var ev = entries[i];
          if (!INPUT_EVENTS[ev.name]) continue;
          var delay = Math.round(ev.processingStart - ev.startTime);
          if (delay < 300 && ev.duration < 500) continue;
          var entry = {
            t: stamp(), kind: "input", ms: Math.round(ev.duration), delayMs: delay,
            event: ev.name, target: describeTarget(ev.target),
          };
          record(entry);
          console.warn("[SLOWINPUT] " + ev.name + " waited " + delay + "ms on " + entry.target);
        }
      }).observe({ type: "event", durationThreshold: 104, buffered: false });
    }
  } catch (e) {
    console.info("[freeze-probe] event-timing observer failed to install:", e && e.message);
  }

  // --- Probe 5: typing that lands outside any text field --------------------
  // "I can click around but the chat box won't take typing" is not a stall:
  // the page keeps running, so probes 1-4 stay silent. The keys reach the page
  // but no text field: focus sits on the body after a re-render removed the
  // focused element, on a button that kept it after a click, or on a field that
  // is read-only or disabled. A burst of plain character keys (three or more,
  // each within two seconds of the last) with no editable element focused is
  // recorded with where focus sat and what was pressed last. WHICH keys were
  // pressed is never recorded: it could be anything the user typed. Keys that
  // never reach this page at all (a native view or another app holding focus)
  // are in the desktop app's native-views.log.
  var MISS_BURST = 3;
  var MISS_GAP_MS = 2000;
  var TEXT_INPUT_TYPES = { text: 1, search: 1, email: 1, url: 1, tel: 1, password: 1, number: 1, "": 1 };
  var lastPress = { target: "", at: 0 };
  var miss = null;
  var missTimer = 0;
  function isEditable(el) {
    if (!el || !el.tagName) return false;
    if (el.isContentEditable) return true;
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") return !!TEXT_INPUT_TYPES[String(el.type || "").toLowerCase()];
    return false;
  }
  function describeFocus(el) {
    if (!el) return "(none)";
    var d = describeTarget(el);
    if (el.disabled) d += "[disabled]";
    if (el.readOnly) d += "[readonly]";
    return d;
  }
  function endMissBurst() {
    missTimer = 0;
    var m = miss;
    miss = null;
    if (!m || m.count < MISS_BURST) return;
    var entry = {
      t: m.t, kind: "keymiss", count: m.count, ms: m.last - m.first, focus: m.focus,
      pressed: m.pressed, pressedAgoMs: m.pressedAgoMs,
    };
    record(entry);
    console.warn("[KEYMISS] " + m.count + " keys went to " + m.focus + " (last press on " + (m.pressed || "?") + ")");
  }
  function onMissKey(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (typeof e.key !== "string" || e.key.length !== 1) return;
    var el = document.activeElement;
    if (isEditable(el)) return;
    var now = Date.now();
    // A pause longer than the gap ends the burst even if its timer has not
    // fired yet (a busy or throttled page runs timers late).
    if (miss && now - miss.last > MISS_GAP_MS) {
      if (missTimer) clearTimeout(missTimer);
      endMissBurst();
    }
    if (!miss) {
      miss = {
        t: stamp(), count: 0, first: now, last: now, focus: describeFocus(el),
        pressed: lastPress.target, pressedAgoMs: lastPress.at ? now - lastPress.at : -1,
      };
    }
    miss.count++;
    miss.last = now;
    if (missTimer) clearTimeout(missTimer);
    missTimer = setTimeout(endMissBurst, MISS_GAP_MS);
  }
  try {
    // Capture and passive: the probe only watches, it never changes where a key goes.
    document.addEventListener("pointerdown", function (e) {
      lastPress = { target: describeTarget(e.target), at: Date.now() };
    }, { capture: true, passive: true });
    document.addEventListener("keydown", onMissKey, { capture: true, passive: true });
  } catch (e) {
    console.info("[freeze-probe] key-miss probe failed to install:", e && e.message);
  }

  console.info("[freeze-probe] installed — inspect with window.__laxFreezeLog");
})();
