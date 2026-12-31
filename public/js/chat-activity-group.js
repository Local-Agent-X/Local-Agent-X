// ── Chat: a reply's groups of tool calls ──
//
// Each stretch of a reply's calls is one line of text, "Read 2 files, ran 1
// command ›", that opens to its calls (chat-turn-flow.js writes the words and
// says which stretch a call is in; app.css draws it as text, not a box).
//
// A closed group is its line and nothing else; a closed card is its header.
// What is inside is drawn when it is first opened. The calls used to be built
// in full behind every closed line, each with its command, its diff and its
// result: a chat of 89 messages held 1,656 unseen cards and 52,000 elements,
// took 0.6 s to draw, and its live reply rebuilt all of its own on every event
// (2026-12-31). What the reader sees without opening anything (the summary,
// failures, the pictures a call looked at or made) is still drawn at once.
//
// Exposes (global): activityCallsOf, drawActivityGroups, drawOnOpen,
//   drawDeferred, setDrawnOpen, toggleActivityGroup, toggleToolCard
// External deps (resolved at call time): makeToolCard, toolSummary,
//   toolCallFull, appendToolChip, updateToolProgress, attachMediaPreview
//   (chat-tool-cards.js), decorateToolCard (chat-tool-call-view.js),
//   toolSegmentsOf (chat-turn-flow.js), _updateActivityOutcome,
//   toolOutcomeOf, renderDeleteNotice (chat-render-artifacts.js, -notices.js).

// ── Drawn on first open ──
const _undrawn = new WeakMap(); // element → what draws its inside

/** `draw` fills `el` the first time it opens; at once when it is open already. */
function drawOnOpen(el, draw) {
  _undrawn.set(el, draw);
  if (el.classList.contains('open')) drawDeferred(el);
}

/** Draw what `el` has been holding back, if it has not been drawn. */
function drawDeferred(el) {
  const draw = _undrawn.get(el);
  if (!draw) return;
  _undrawn.delete(el);
  el.dataset.drawn = '1';
  try { draw(); } catch (e) { console.error('[chat] tool call render error:', e); }
}

/** Open or close a group or a card; the only way either is opened. */
function setDrawnOpen(el, open) {
  if (open) drawDeferred(el);
  el.classList.toggle('open', open);
  const header = el.querySelector(':scope > .activity-group-header');
  if (header) header.setAttribute('aria-expanded', open ? 'true' : 'false');
}

/** Open or close a group from its header line. */
function toggleActivityGroup(header) {
  setDrawnOpen(header.parentElement, !header.parentElement.classList.contains('open'));
}

/** Open or close a call's card from its header. */
function toggleToolCard(header) {
  setDrawnOpen(header.parentElement, !header.parentElement.classList.contains('open'));
}

// ── The calls ──

// Every call of a reply, in order: { start, end (null while it runs), seg, key }.
//
// Each start is paired with a DISTINCT end. A plain name match resolved every
// same-named start to the FIRST end, so when one tool ran N times in a turn
// (11× generate_image) the first result rendered N times and the others never
// showed. The call id decides when both sides carry a matching one; otherwise
// ends are consumed in order per tool name (codex ids are composite and don't
// always line up start↔end, so id-only pairing can miss).
//
// `key` is the call's stable identity across rebuilds (preserveOpenState and
// restoreActivityScroll, chat-render-open-state.js): its id, or its name and
// ordinal for the providers that send none, which the append-only event list
// makes deterministic.
function activityCallsOf(toolEvents, blocks) {
  const endsById = new Map();
  const endsByName = new Map();
  for (const t of toolEvents) {
    if (t.type !== 'end') continue;
    if (t.toolCallId) endsById.set(t.toolCallId, t);
    if (!endsByName.has(t.name)) endsByName.set(t.name, []);
    endsByName.get(t.name).push(t);
  }
  const segments = toolSegmentsOf(blocks);
  const nameCursor = new Map();
  const usedEnds = new Set();
  const ordinals = new Map();
  const calls = [];
  for (const start of toolEvents) {
    if (start.type !== 'start') continue;
    const ord = ordinals.get(start.name) || 0;
    ordinals.set(start.name, ord + 1);
    let end = (start.toolCallId && endsById.get(start.toolCallId)) || null;
    if (!end) {
      // An end already paired by id is not this call's: a second same-named
      // call still running was handed the first one's end.
      const list = endsByName.get(start.name) || [];
      let i = nameCursor.get(start.name) || 0;
      while (i < list.length && usedEnds.has(list[i])) i++;
      end = list[i] || null;
      nameCursor.set(start.name, i + 1);
    }
    if (end) usedEnds.add(end);
    calls.push({ start, end, seg: segments.of(start), key: start.toolCallId ? 'id:' + start.toolCallId : start.name + '#' + ord });
  }
  return calls;
}

function _makeActivityGroup() {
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
    // group and the body's 320px fold. This module owns the MARKUP only; the
    // latest action and the tick are written by _updateActivityOutcome
    // (chat-render-artifacts.js), the "landed below the fold" badge by
    // chat-render-open-state.js (the only module that knows where the reader is
    // parked), which reads the hidden count.
    `<div class="activity-latest"><span class="activity-latest-text"></span><span class="activity-unseen" style="display:none"></span></div>` +
    `<div class="activity-group-body"></div>`;
  return group;
}

// Draw the reply's groups into `bodyEl`, each in the slot of the stretch its
// calls ran in (renderTimelineBlocks), or in the bubble body itself for a row
// without a block timeline. `data` is _renderAssistantToolArtifacts' own;
// `data.activityNotices` are the lines that belong inside the newest group.
// Returns the groups.
function drawActivityGroups(bodyEl, calls, data) {
  const slots = [...bodyEl.children].filter((c) => c.classList.contains('tool-segment'));
  const slotOf = (seg) => slots.find((s) => s.dataset.seg === String(seg)) || slots[slots.length - 1] || bodyEl;
  const bySlot = new Map(); // slot → its calls
  for (const call of calls) {
    const slot = slotOf(call.seg);
    if (!bySlot.has(slot)) bySlot.set(slot, []);
    bySlot.get(slot).push(call);
  }
  const drawn = [...bySlot].map(([slot, own]) => {
    const group = _makeActivityGroup();
    group.dataset.key = 'g:' + own[0].key;
    const count = group.querySelector('.activity-count');
    count.setAttribute('data-total', String(own.length));
    count.textContent = String(own.length);
    slot.appendChild(group);
    // What a call looked at or made shows without opening its group.
    for (const { start, end } of own) if (end) attachMediaPreview(group, start.name, end.result || '', end.media, end.metadata);
    return { group, calls: own };
  });
  drawn.forEach((g, i) => {
    const newest = i === drawn.length - 1;
    _updateActivityOutcome(g.group, g.calls.map((c) => c.start), g.calls.map((c) => c.end).filter(Boolean), !data.stopNote && newest);
    const inside = _insideOf(g, drawn, data);
    drawOnOpen(g.group, () => _drawGroupInside(g.group, g.calls, inside, data.progressByTool || {}));
  });
  return drawn.map((g) => g.group);
}

// What else is drawn among this group's cards: chips and the reply's own
// deletions on the newest group, and a running tool's latest progress on the
// newest group that ran it (the newest of all when none did).
function _insideOf(g, drawn, data) {
  const newest = drawn[drawn.length - 1];
  const ran = (group, name) => group.calls.some((c) => c.start.name === name);
  const progress = Object.entries(data.progressByTool || {}).filter(([name, entry]) => {
    if (!entry || typeof entry.message !== 'string') return false;
    // A tool that ended carries its final result; progress would clobber it.
    if (drawn.some((d) => d.calls.some((c) => c.end && c.start.name === name))) return false;
    return (drawn.filter((d) => ran(d, name)).pop() || newest) === g;
  });
  return { progress, chips: g === newest ? data.chips || [] : [], notices: g === newest ? data.activityNotices || [] : [] };
}

function _drawGroupInside(group, calls, inside, progressByTool) {
  const body = group.querySelector('.activity-group-body');
  // Consecutive calls of one tool share one card, "bash ×6".
  const runs = [];
  for (const call of calls) {
    const last = runs[runs.length - 1];
    if (last && last[0].start.name === call.start.name) last.push(call);
    else runs.push([call]);
  }
  for (const run of runs) body.appendChild(_makeRunCard(run, progressByTool));
  for (const chip of inside.chips) appendToolChip(body, chip);
  for (const [name, entry] of inside.progress) updateToolProgress(body, name, entry.message);
  for (const n of inside.notices) {
    const notice = renderDeleteNotice(n);
    notice.classList.add('in-activity');
    body.appendChild(notice);
  }
}

// One card for a run of calls of the same tool. The header names the newest;
// opened, it shows the newest result, with the calls still waiting under it.
function _makeRunCard(run, progressByTool) {
  const newest = run[run.length - 1];
  const { name, args } = newest.start;
  const card = makeToolCard(name, args || {});
  card.dataset.key = run[0].key; // later calls folded in do not re-key it
  card.setAttribute('data-call-count', String(run.length));
  if (run.length > 1) card.querySelector('.tool-count').textContent = '×' + run.length;
  const endedAt = run.findLastIndex((c) => c.end);
  const outcome = endedAt >= 0 ? toolOutcomeOf(run[endedAt].end) : null;
  if (outcome) card.querySelector('.indicator').className = 'indicator ' + (outcome.ok ? 'allowed' : 'blocked');
  drawOnOpen(card, () => {
    const detail = card.querySelector('.tool-detail');
    if (outcome) detail.textContent = outcome.text;
    run.slice(endedAt + 1).forEach((call, i) => {
      const nth = endedAt + 2 + i;
      if (nth === 1) return; // the card's own first call
      const sub = document.createElement('div');
      sub.style.cssText = 'font-size:.72rem;color:var(--muted);padding:.2rem 0;border-top:1px solid var(--border,#333);margin-top:.2rem';
      sub.textContent = '#' + nth + ' ' + toolSummary(call.start.name, call.start.args || '');
      detail.appendChild(sub);
    });
    // The call itself above its result: command, diff, clock, Copy (chat-tool-call-view.js).
    if (typeof decorateToolCard === 'function') decorateToolCard(card, newest.start, newest.end, progressByTool[name]);
  });
  return card;
}

if (typeof window !== 'undefined') Object.assign(window, { toggleActivityGroup, toggleToolCard });
