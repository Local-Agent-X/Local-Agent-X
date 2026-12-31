// ── Chat tool cards ──
//
// Tool-card UI: per-tool summary lines, the activity-group collapsible
// wrapper that groups consecutive tool calls, the approval card that asks
// the user to allow a high-risk call, and the structured chip that surfaces
// out-of-band metadata (e.g. blocked-by-op with a kill button) WITHOUT
// putting machine identifiers in the model's text channel — see
// test/op-submit-async-self-block.test.ts for why that matters.
//
// Extracted from chat.js. Functions stay window-scoped (classic script tag)
// so existing chat.js call sites keep working without a module rewrite.
//
// External deps from chat.js:
//   - window.esc                    (defined in shared.js)
//   - apiPost                       (defined in shared-api.js)
//   - window.sendApprovalResponse   (helper exposed by chat.js — wraps the
//                                    chat WS send so this module never
//                                    touches chat WS state directly)

// The whole call, for the summary's tooltip: the summary is cut to fit the
// line, and the command or address it cut was nowhere else (2026-12-11).
function toolCallFull(name, args) {
  const a = args || {};
  const main = a.command || a.url || a.query || a.path || a.prompt || a.task;
  const text = typeof main === 'string' ? main : JSON.stringify(a, null, 1);
  return (name + ': ' + text).slice(0, 2000);
}

function toolSummary(name, args) {
  switch (name) {
    case 'browser': {
      const a = args.action || '';
      if (a === 'navigate') return `Opening ${args.url || 'page'}...`;
      if (a === 'snapshot') return 'Scanning page elements...';
      if (a === 'click') return args.ref ? `Clicking [${args.ref}]...` : `Clicking ${args.selector || 'element'}...`;
      if (a === 'click_text') return `Clicking "${args.text || ''}"...`;
      if (a === 'fill') return args.ref ? `Typing into [${args.ref}]...` : `Typing into ${args.selector || 'field'}...`;
      if (a === 'screenshot') return 'Taking screenshot...';
      if (a === 'extract') return 'Reading page content...';
      return `Browser: ${a}`;
    }
    case 'read': return `Reading ${(args.path || '').split(/[/\\]/).pop() || 'file'}`;
    case 'write': return `Writing ${(args.path || '').split(/[/\\]/).pop() || 'file'}`;
    case 'edit': return `Editing ${(args.path || '').split(/[/\\]/).pop() || 'file'}`;
    case 'bash': return `Running: ${(args.command || '').slice(0, 50)}`;
    case 'http_request': return `${args.method || 'GET'} ${(args.url || '').slice(0, 50)}`;
    case 'memory_search': return `Searching memory: "${(args.query || '').slice(0, 40)}"`;
    case 'memory_save': return `Saving to ${args.target || 'daily'} memory`;
    case 'generate_image': return `Generating: ${(args.prompt || '').slice(0, 40)}...`;
    case 'edit_image': return `Editing image: ${(args.prompt || '').slice(0, 40)}...`;
    case 'self_edit': return `Modifying LAX source: ${args.task || '(no task)'}`;
    default: return `${name} ${JSON.stringify(args).slice(0, 60)}`;
  }
}

// `offer`: a choice the server offers beside Approve ("Always trust
// thrivemetrics.com for Invo"). It takes the checkbox's place; ticked and
// approved, the server reads it as taken (approval-manager.ts resolveApproval).
function makeApprovalCard(approvalId, toolName, context, argsPreview, rememberable = true, offer) {
  const card = document.createElement('div');
  card.className = 'approval-card';
  card.setAttribute('data-id', approvalId);
  card.innerHTML =
    '<div class="approval-header"><span class="approval-icon">&#9888;</span>'
    + '<div class="approval-title">Approval needed: <b>' + esc(toolName) + '</b></div></div>'
    + '<div class="approval-context">' + esc(context || '') + '</div>'
    + (argsPreview ? '<details class="approval-args"><summary>args</summary><pre>' + esc(argsPreview) + '</pre></details>' : '')
    + '<div class="approval-actions">'
    +   '<button class="btn-approve">Approve</button>'
    +   '<button class="btn-deny">Deny</button>'
    // A box the server would ignore is a control that silently does nothing.
    +   (offer ? '<label class="approval-always approval-offer"><input type="checkbox" class="always-cb"> ' + esc(offer) + '</label>'
      : rememberable ? '<label class="approval-always"><input type="checkbox" class="always-cb"> Always for this session</label>' : '')
    + '</div>'
    + '<div class="approval-status"></div>';

  const send = (approved) => {
    const cb = card.querySelector('.always-cb');
    const always = !!(cb && cb.checked);
    let sent = false;
    try {
      if (typeof window.sendApprovalResponse === 'function') {
        // Durable-sourced cards (rediscovered via /api/approvals/pending)
        // carry an opId in the store — the server needs it to resolve an
        // approval that isn't live in-process. Looked up at click time so
        // callers of makeApprovalCard don't have to thread it through.
        const found = (window.ChatStreamStore && typeof ChatStreamStore.findApproval === 'function')
          ? ChatStreamStore.findApproval(approvalId) : null;
        const opId = found && found.approval ? found.approval.opId : null;
        sent = window.sendApprovalResponse(approvalId, approved, approved && always, opId) === true;
      }
    } catch (e) { console.error('[approvals] the answer could not be sent', e); }
    // Not sent: the agent is still waiting, so the card claims nothing and
    // keeps its buttons for when the connection is back.
    if (!sent) {
      card.querySelector('.approval-status').textContent = 'Not sent: the connection to the agent is down. Answer again when it is back.';
      return;
    }
    card.querySelector('.approval-status').textContent = approved ? (always ? (offer ? 'Approved, and ' + offer.charAt(0).toLowerCase() + offer.slice(1) : 'Approved (remembered for session)') : 'Approved') : 'Denied';
    card.classList.add(approved ? 'approved' : 'denied');
    card.querySelectorAll('button').forEach(b => b.disabled = true);
  };
  card.querySelector('.btn-approve').addEventListener('click', () => send(true));
  card.querySelector('.btn-deny').addEventListener('click', () => send(false));
  // A decision the server durably RECORDED (delivery:'recorded' — see
  // applyApprovalRecordedState) survives re-renders through the store flag:
  // rebuild paths call makeApprovalCard fresh, so re-apply the state here.
  try {
    const found = (window.ChatStreamStore && typeof ChatStreamStore.findApproval === 'function')
      ? ChatStreamStore.findApproval(approvalId) : null;
    if (found && found.approval && found.approval.delivery === 'recorded') {
      applyApprovalRecordedState(card, found.approval.status === 'approved');
    }
  } catch {}
  return card;
}

// Flip an approval card to the RECORDED resolved state — the answer was
// durably stored (the op wasn't live in-process, e.g. server restarted since
// the ask) and applies when the agent resumes, unlike a normal live settle.
// The note is a separate element (not the .approval-status text) so the
// artifacts re-render path — which overwrites that text with plain
// 'Approved'/'Denied' — can't clobber the recorded copy. Reuses existing
// approval-card classes; no app.css hook needed.
function applyApprovalRecordedState(card, approved) {
  if (!card) return;
  card.classList.add(approved ? 'approved' : 'denied');
  card.classList.add('recorded');
  const statusEl = card.querySelector('.approval-status');
  if (statusEl) statusEl.textContent = approved ? 'Approved' : 'Denied';
  if (!card.querySelector('.approval-recorded-note')) {
    const note = document.createElement('div');
    note.className = 'approval-status approval-recorded-note';
    note.textContent = 'Recorded — applies when the agent resumes';
    card.appendChild(note);
  }
  card.querySelectorAll('button').forEach(b => b.disabled = true);
}

function makeToolCard(name, args, riskLevel, context) {
  const card = document.createElement('div'); card.className = 'tool-card'; card.setAttribute('data-tool-name', name);
  card.setAttribute('data-call-count', '1');
  card.innerHTML = `<div class="tool-header" onclick="this.parentElement.classList.toggle('open')"><span class="indicator"></span><span class="tool-name">${esc(name)}</span><span class="tool-count" style="font-size:.7rem;margin-right:.3rem"></span><span class="tool-summary" title="${esc(toolCallFull(name, args))}" style="color:var(--muted);font-size:.72rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${esc(toolSummary(name, args))}</span><span class="chevron">&#9654;</span></div>`
    + `<div class="tool-detail">executing...</div>`;
  return card;
}

/**
 * Render a structured chip on the most recent tool-card in `bodyEl`.
 * Tools (e.g. op_submit_async, self_edit) emit `tool_chip` events out-of-band
 * to surface op ids + kill buttons WITHOUT putting machine identifiers in
 * the model's text channel. Without out-of-band rendering the model parrots
 * its own host op id back as a fake delegation message — see
 * test/op-submit-async-self-block.test.ts.
 */
function appendToolChip(bodyEl, chip) {
  const cards = bodyEl.querySelectorAll('.tool-card');
  const last = cards[cards.length - 1];
  if (!last) return;
  const el = document.createElement('div');
  el.className = 'tool-chip';
  el.setAttribute('data-chip-kind', chip.kind || '');
  if (chip.opId) el.setAttribute('data-op-id', chip.opId);
  el.style.cssText = 'display:flex;align-items:center;gap:.5rem;margin-top:.4rem;padding:.3rem .55rem;border:1px solid var(--border,#3a3a3a);border-radius:.4rem;background:rgba(255,255,255,.02);font-size:.72rem;color:var(--muted,#888)';
  const labelHtml = `<span class="chip-label" style="font-weight:600;color:var(--text,#ddd)">${esc(chip.label || 'Blocked')}</span>`;
  const detailHtml = chip.detail
    ? `<span class="chip-detail" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${esc(chip.detail)}</span>`
    : '<span style="flex:1"></span>';
  el.innerHTML = labelHtml + detailHtml;
  if (Array.isArray(chip.actions)) {
    for (const a of chip.actions) {
      const btn = document.createElement('button');
      btn.className = 'chip-action';
      btn.textContent = a.label || a.tool || 'Run';
      btn.style.cssText = 'padding:.15rem .5rem;border:1px solid var(--border,#3a3a3a);border-radius:.3rem;background:transparent;color:inherit;font:inherit;cursor:pointer';
      btn.addEventListener('click', () => {
        btn.disabled = true; btn.textContent = '…'; btn.title = '';
        apiPost('/api/op/kill', { op_id: a?.args?.op_id || chip.opId }).then(j => {
          if (j?.ok) { btn.textContent = 'killed'; return; }
          // The route sends no error only when the op is unknown or already over.
          btn.textContent = j?.error ? 'failed' : 'not running';
          btn.title = j?.error || 'This op has already finished or no longer exists.';
          btn.disabled = false;
        }).catch(() => { btn.textContent = 'error'; btn.disabled = false; });
      });
      el.appendChild(btn);
    }
  }
  last.appendChild(el);
}

/**
 * Find or create the last activity-group inside this container. Activity
 * groups consolidate ALL consecutive tool calls of one stretch of a response
 * into one line of text, "Read 2 files, ran 1 command ›", that opens to the
 * calls (chat-turn-flow.js writes the words; app.css draws it as text, not a
 * box). The count is kept, hidden, for the "new actions" badge
 * (chat-render-open-state.js).
 */
function ensureActivityGroup(container) {
  const last = container.lastElementChild;
  if (last && last.classList && last.classList.contains('activity-group')) {
    return last;
  }
  const group = document.createElement('div');
  group.className = 'activity-group';
  group.innerHTML =
    `<div class="activity-group-header" role="button" tabindex="0" aria-expanded="false" onclick="toggleActivityGroup(this)" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleActivityGroup(this)}">` +
      `<span class="activity-tick">⚙</span>` +
      `<span class="activity-label">Working</span>` +
      `<span class="activity-count" data-total="0">0</span>` +
      `<span class="activity-chevron">›</span>` +
    `</div>` +
    // Status line OUTSIDE the collapsible body, so it survives both a collapsed
    // group and the body's 320px fold. This module owns the MARKUP only; each
    // half is written by the module that owns its data — the latest action and
    // the .activity-tick state by _updateActivityOutcome (chat-render-artifacts.js,
    // the only pass that has the tool END events), the "landed below the fold"
    // badge by chat-render-open-state.js (the only module that knows where the
    // reader is parked). A card append knows neither, so it writes neither.
    `<div class="activity-latest"><span class="activity-latest-text"></span><span class="activity-unseen" style="display:none"></span></div>` +
    `<div class="activity-group-body"></div>`;
  container.appendChild(group);
  return group;
}

/** Open or close a group from its header line. */
function toggleActivityGroup(header) {
  const group = header.parentElement;
  const open = group.classList.toggle('open');
  header.setAttribute('aria-expanded', open ? 'true' : 'false');
}
if (typeof window !== 'undefined') window.toggleActivityGroup = toggleActivityGroup;

function appendToolCardGrouped(container, name, args, riskLevel, context) {
  const group = ensureActivityGroup(container);
  const body = group.querySelector('.activity-group-body');
  const cards = body.querySelectorAll('.tool-card');
  const last = cards[cards.length - 1];

  // Same-name dedup INSIDE the group (preserves the legacy "bash x6" UX).
  if (last && last.getAttribute('data-tool-name') === name) {
    const count = parseInt(last.getAttribute('data-call-count') || '1', 10) + 1;
    last.setAttribute('data-call-count', String(count));
    const countEl = last.querySelector('.tool-count');
    if (countEl) countEl.textContent = '×' + count;
    const summary = last.querySelector('.tool-summary');
    if (summary) { summary.textContent = toolSummary(name, args); summary.title = toolCallFull(name, args); }
    const detail = last.querySelector('.tool-detail');
    if (detail) {
      const sub = document.createElement('div');
      sub.style.cssText = 'font-size:.72rem;color:var(--muted);padding:.2rem 0;border-top:1px solid var(--border,#333);margin-top:.2rem';
      sub.textContent = '#' + count + ' ' + toolSummary(name, args);
      detail.appendChild(sub);
    }
    bumpActivityCount(group);
    return last;
  }
  const card = makeToolCard(name, args, riskLevel, context);
  body.appendChild(card);
  bumpActivityCount(group);
  return card;
}

function bumpActivityCount(group) {
  const countEl = group.querySelector('.activity-count');
  if (!countEl) return;
  const cur = parseInt(countEl.getAttribute('data-total') || '0', 10) + 1;
  countEl.setAttribute('data-total', String(cur));
  countEl.textContent = String(cur);
  // The same words the full repaint writes (chat-render-artifacts.js), from
  // the cards: one name per call, a ×N card counting N.
  const label = group.querySelector('.activity-label');
  if (label && typeof activitySummaryOf === 'function') {
    const names = [];
    for (const card of group.querySelectorAll('.activity-group-body .tool-card')) {
      const n = parseInt(card.getAttribute('data-call-count') || '1', 10) || 1;
      for (let i = 0; i < n; i++) names.push(card.getAttribute('data-tool-name') || '');
    }
    label.textContent = activitySummaryOf(names);
  }
}

function updateToolProgress(container, toolName, message) {
  // Find the last tool card matching this tool name
  const cards = container.querySelectorAll('.tool-card[data-tool-name="' + toolName + '"]');
  let card = cards.length > 0 ? cards[cards.length - 1] : null;
  if (!card) { const all = container.querySelectorAll('.tool-card'); card = all.length > 0 ? all[all.length - 1] : null; }
  if (!card) return;

  const detailEl = card.querySelector('.tool-detail');
  if (!detailEl) return;
  const summary = card.querySelector('.tool-summary');

  // Two message shapes:
  //   structured: "45%|237/1102 conversations, 500 chunks|conversations-003.json"
  //               → fills the existing progress bar
  //   free-form:  "Calling Write…" / a sentence from a CLI subprocess
  //               → wraps multi-line in a scrollable text panel (build_app's
  //                 codex/claude streams emit free-form, sometimes long)
  const parts = message.split('|');
  const pctMaybe = parts.length >= 2 ? parseInt(parts[0], 10) : NaN;
  const isStructured = !isNaN(pctMaybe) && pctMaybe >= 0 && pctMaybe <= 100;

  if (isStructured) {
    const detail = parts[1] || '';
    const file = parts[2] || '';
    if (summary) summary.textContent = detail;
    const oldText = detailEl.querySelector('.tool-progress-text');
    if (oldText) oldText.remove();
    let bar = detailEl.querySelector('.tool-progress-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'tool-progress-bar';
      bar.innerHTML = '<div class="tool-progress-fill"></div><span class="tool-progress-label"></span>';
      detailEl.textContent = '';
      detailEl.appendChild(bar);
      card.classList.add('open');
    }
    const fill = bar.querySelector('.tool-progress-fill');
    const label = bar.querySelector('.tool-progress-label');
    if (fill) fill.style.width = pctMaybe + '%';
    if (label) label.textContent = pctMaybe + '% — ' + detail + (file ? ' (' + file + ')' : '');
  } else {
    if (summary) summary.textContent = message;
    const oldBar = detailEl.querySelector('.tool-progress-bar');
    if (oldBar) oldBar.remove();
    let textEl = detailEl.querySelector('.tool-progress-text');
    if (!textEl) {
      textEl = document.createElement('div');
      textEl.className = 'tool-progress-text';
      detailEl.textContent = '';
      detailEl.appendChild(textEl);
      card.classList.add('open');
    }
    textEl.textContent = message;
  }
}

// ── The pictures the agent looked at ──
//
// A tool that shows the model a picture (view_image, a screenshot, a page
// capture) left the reader with "read 1 file" and nothing to look at. Each one
// is now a small thumbnail at the end of its group's line, one per picture, and
// a click opens it large in the viewer (image-viewer.js), which steps through
// every picture the reply looked at (the owner, 2026-12-30: "we see a small
// picture in chat that we can click on and make big").
//
// The server keeps the copy the model saw and names it on the result
// (`metadata.pictures`, src/tool-execution/shown-pictures.ts); the names reach
// here on the live tool_end event and on a reloaded row alike. A result's
// metadata is partly a tool's own, so only a name of that exact shape is drawn.
var SHOWN_PICTURE_NAME = /^shown-[0-9a-f]{32}\.(?:png|jpg|webp|gif)$/;

// Pure: the kept pictures a result names, in the order the model saw them.
function shownPicturesOf(metadata) {
  var pictures = metadata && metadata.pictures;
  if (!Array.isArray(pictures)) return [];
  return pictures.filter(function (n) { return typeof n === 'string' && SHOWN_PICTURE_NAME.test(n); });
}

// The strip a group's thumbnails sit in, made on the first one. It follows the
// group's line, so a closed group still shows what its calls looked at.
function _shownStripOf(card) {
  var group = card.closest('.activity-group');
  var host = group || card.parentElement;
  if (!host) return null;
  var strip = host.querySelector(':scope > .shown-pictures');
  if (strip) return strip;
  strip = document.createElement('div');
  strip.className = 'shown-pictures';
  var header = group && group.querySelector(':scope > .activity-group-header');
  if (header) header.insertAdjacentElement('afterend', strip);
  else host.appendChild(strip);
  return strip;
}

// Draw the thumbnails of one ended call. A picture already on the strip is not
// drawn again: a render pass repeats every call, and looking at the same
// picture twice in one stretch is still one picture to show.
function attachShownPictures(card, metadata) {
  var names = shownPicturesOf(metadata);
  if (!card || names.length === 0) return;
  var strip = _shownStripOf(card);
  if (!strip) return;
  var tok = (typeof AUTH_TOKEN === 'string' && AUTH_TOKEN) ? '?token=' + encodeURIComponent(AUTH_TOKEN) : '';
  names.forEach(function (name) {
    var path = '/uploads/' + name;
    var drawn = Array.prototype.some.call(strip.querySelectorAll('img'), function (el) {
      return (el.getAttribute('src') || '').split('?')[0] === path;
    });
    if (drawn) return;
    var img = document.createElement('img');
    img.src = path + tok;
    img.alt = 'Picture the agent looked at';
    img.title = 'Click to enlarge';
    img.loading = 'lazy';
    // A copy that is gone (another computer's chat, a cleared folder) leaves no broken frame.
    img.addEventListener('error', function () { img.remove(); });
    strip.appendChild(img);
  });
}

// Inline media preview for generate_image / edit_image / generate_video tool
// results. Injects an <img> / <video> directly into the assistant's message
// body — NOT inside the collapsed Agent activity dropdown. The dropdown
// keeps the tool metadata; the image is the artifact and belongs in the
// chat at full size.
//
// Static routes /images/ and /videos/ require ?token= for auth (request-
// handler.ts gates them). AUTH_TOKEN comes from shared.js.
const MEDIA_PREVIEW_TOOLS = new Set(['generate_image', 'edit_image', 'generate_video']);

// The files a tool result produced, as /images/<file> | /videos/<file> routes.
// `media` (the tool_end event's and the reloaded row's carry: the file's name
// under its route, from the server's `_media`) is the answer when present. The
// text scan serves only rows persisted before the carry existed (2026-10-18):
// a ready URL (/images/X.png), or the bare "workspace\images\X.png" path the
// projection once persisted instead of the result.
function mediaRoutesOf(result, media) {
  if (media && typeof media.name === 'string' && media.name && (media.kind === 'image' || media.kind === 'video')) {
    return ['/' + media.kind + 's/' + media.name];
  }
  const found = [];
  if (!result) return found;
  const urlRe = /\/(?:images|videos)\/[A-Za-z0-9._-]+/g;
  for (const m of result.matchAll(urlRe)) found.push(m[0]);
  const pathRe = /workspace[\\/](images|videos)[\\/]([A-Za-z0-9._-]+)/g;
  for (const m of result.matchAll(pathRe)) found.push('/' + m[1] + '/' + m[2]);
  return found;
}

function attachMediaPreview(card, toolName, result, media, metadata) {
  if (!card) return;
  // What the call looked at, small, on its group's line (above).
  attachShownPictures(card, metadata);
  if (!result && !media) return;
  // A picture or video any tool sent (send_video, send_image) carries `media`;
  // the media tools' text is scanned too, for rows saved before the carry.
  const sent = media && (media.kind === 'image' || media.kind === 'video');
  if (!MEDIA_PREVIEW_TOOLS.has(toolName) && !sent) return;

  // Find the assistant message body to host the preview. Fall back to the
  // card itself if we can't locate one (shouldn't happen in practice).
  const host = card.closest('.msg-body') || card.closest('.msg.assistant') || card.parentElement;
  if (!host) return;

  const found = mediaRoutesOf(result, media);
  // Dedupe — tool results commonly emit the same artifact twice (e.g. "Saved
  // at workspace\images\X.png ... URL: /images/X.png") which would otherwise
  // produce two side-by-side previews of the same image.
  let matches = [...new Set(found)];
  if (matches.length === 0) return;

  // Skip artifacts already previewed in this message body. The same image can
  // reach attachMediaPreview through more than one render pass for one turn
  // (the live swap paints it, then finalize rebuilds; a re-emitted tool event
  // can also repeat it). attachMediaPreview has no other cross-call dedupe, so
  // without this the same generated image stacks twice in the bubble.
  const already = new Set(
    [...host.querySelectorAll('.tool-media-preview img, .tool-media-preview video')]
      .map(el => (el.getAttribute('src') || '').split('?')[0])
  );
  matches = matches.filter(p => !already.has(p));
  if (matches.length === 0) return;

  const tok = (typeof AUTH_TOKEN === 'string' && AUTH_TOKEN) ? '?token=' + encodeURIComponent(AUTH_TOKEN) : '';
  const wrap = document.createElement('div');
  wrap.className = 'tool-media-preview';
  wrap.style.cssText = 'margin:.6rem 0;display:flex;flex-wrap:wrap;gap:.5rem';

  for (const path of matches) {
    const url = path + tok;
    if (path.startsWith('/videos/')) {
      const v = document.createElement('video');
      v.src = url;
      v.controls = true;
      v.preload = 'metadata';
      v.style.cssText = 'max-width:100%;max-height:520px;border-radius:8px;background:#000';
      wrap.appendChild(v);
    } else {
      // Not a link: a click opens the picture in the viewer (image-viewer.js).
      // As a link it opened a small window of its own.
      const img = document.createElement('img');
      img.src = url;
      img.alt = 'generated image';
      img.loading = 'lazy';
      img.style.cssText = 'max-width:100%;max-height:640px;border-radius:8px;display:block;cursor:zoom-in';
      wrap.appendChild(img);
    }
  }
  // Insert above the activity-group so the image is the first thing the
  // user sees, with the tool-call metadata tucked below it.
  const group = host.querySelector(':scope > .activity-group');
  if (group) host.insertBefore(wrap, group);
  else host.appendChild(wrap);
}
