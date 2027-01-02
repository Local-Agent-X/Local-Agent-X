// ── Side panel: Overview, plan usage ──
//
// How much is left of the plan this chat's model runs on, under the Overview's
// Context: one line that is always there, and behind it a bar and the reset
// time of each limit. The numbers and the words in place of them are the
// server's (`planUsage` in GET /api/sessions/<id>/context,
// src/providers/plan-usage.ts), as on the phone's context sheet. They are read
// when the Overview opens, the chat or its model changes, the context meter
// moves, and once a minute while it shows, for what other chats used. Opening
// the line says so to the server (?plan=1), which may then ask the provider
// again and answers `refreshing` meanwhile: it is read again shortly.
//
// Pure HTML: overviewPlanSection(plan, now, open). External deps at call time:
// esc, apiFetch (shared.js), overviewSection, overviewDropHtml,
// overviewChevron, overviewChatId, renderOverview (side-overview.js).

var OVERVIEW_PLAN_OPEN_TTL_MS = 15000;
var OVERVIEW_PLAN_SHOWN_TTL_MS = 60000;
var OVERVIEW_PLAN_REFRESHING_MS = 3000;
// Older numbers say when they are from on the line itself.
var OVERVIEW_PLAN_FRESH_MS = 10 * 60000;

// `data`: the server's planUsage, null until one came. `asked`, `answered`:
// answers may cross, and one asked before the one on screen is dropped.
function overviewNoPlan() {
  return { chatId: '', data: null, open: false, asked: 0, answered: 0, askedAt: 0, meter: null };
}
var overviewPlan = overviewNoPlan();

// Pure: the plan as it is at `now`: a limit that has reset since is a new one,
// and nothing is known of it until the next reply.
function overviewPlanNow(plan, now) {
  if (plan.state !== 'reported') return plan;
  var windows = (plan.windows || []).filter(function (w) { return !w.resetsAt || w.resetsAt > now; });
  return windows.length ? Object.assign({}, plan, { windows: windows }) : Object.assign({}, plan, { state: 'waiting', windows: [], note: 'Shows after the next reply.' });
}

// Pure: "3:42 PM" today, "Tue 3:42 PM" within the week, else with the date.
function overviewPlanTime(at, now) {
  var d = new Date(at);
  var time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  var near = Math.abs(at - now) < 6 * 86400000;
  return d.toLocaleDateString([], near ? { weekday: 'short' } : { month: 'short', day: 'numeric' }) + ' ' + time;
}

function overviewPlanLeft(w) {
  var level = w.remainingPercent <= 10 ? ' low' : w.remainingPercent <= 25 ? ' warn' : '';
  return '<span class="overview-plan-left' + level + '">' + Number(w.remainingPercent) + '% left</span>';
}

// Pure: the server's warning that a limit runs out before it resets, in its own
// words (src/providers/plan-pace.ts), for as long as they hold.
function overviewPlanWarning(warning, now) {
  if (!warning || !warning.text || !(warning.until > now)) return '';
  return '<div class="overview-plan-warning">' + esc(warning.text) + (warning.suggestion ? '<div class="overview-muted">' + esc(warning.suggestion) + '</div>' : '') + '</div>';
}

// The warning names days, so the server is told whose ("America/Chicago").
function overviewPlanZone() {
  return { headers: { 'X-Time-Zone': Intl.DateTimeFormat().resolvedOptions().timeZone } };
}

// Pure: the section, or '' while there is nothing from the server to say.
function overviewPlanSection(plan, now, open) {
  if (!plan) return '';
  var p = overviewPlanNow(plan, now);
  if (p.state !== 'reported') {
    return overviewSection('Plan usage', '<div class="overview-plan-note">' + (p.label ? '<span>' + esc(p.label) + '</span> ' : '') + esc(p.note || '') + '</div>');
  }
  var line = p.windows.map(function (w) {
    return '<span class="overview-plan-window"><span class="overview-plan-name">' + esc(String(w.label).replace(' limit', '')) + '</span> ' + overviewPlanLeft(w) + '</span>';
  }).join('');
  var old = !open && now - p.at > OVERVIEW_PLAN_FRESH_MS ? '<div class="overview-muted">As of ' + esc(overviewPlanTime(p.at, now)) + '</div>' : '';
  var row = '<div class="overview-open" data-overview-plan role="button" tabindex="0" aria-expanded="' + !!open + '" title="When each limit resets">' +
    '<div class="overview-row"><span class="overview-plan-line">' + line + '</span>' + overviewChevron() + '</div>' + old + '</div>';
  return overviewSection('Plan usage', overviewPlanWarning(p.warning, now) + overviewDropHtml(row, open ? overviewPlanDetail(p, now) : ''));
}

function overviewPlanDetail(p, now) {
  return '<div class="overview-section"><div class="overview-ctx-total">' + esc(p.label) + '</div>' + p.windows.map(function (w) {
    return '<div class="overview-plan-limit"><div class="overview-row"><span>' + esc(w.label) + '</span>' + overviewPlanLeft(w) + '</div>' +
      '<div class="overview-bar" role="img" aria-label="' + esc(w.label + ', ' + w.remainingPercent + '% left') + '"><i style="width:' + Number(w.remainingPercent) + '%"></i></div>' +
      (w.resetsAt ? '<div class="overview-muted">Resets ' + esc(overviewPlanTime(w.resetsAt, now)) + '</div>' : '') + '</div>';
  }).join('') + '<div class="overview-muted overview-plan-from">As of ' + esc(overviewPlanTime(p.at, now)) + '. Counts everything on this account, not only this chat.</div></div>';
}

// A question to the context endpoint goes out, whoever asks it (also the open
// Context detail, side-overview.js): its number, for the answer.
function overviewPlanAsked() {
  var chatId = overviewChatId();
  if (overviewPlan.chatId !== chatId) { overviewPlan = overviewNoPlan(); overviewPlan.chatId = chatId; }
  overviewPlan.askedAt = Date.now();
  overviewPlan.meter = window.lastContextStatus || null;
  return { of: overviewPlan, turn: ++overviewPlan.asked };
}

function overviewPlanAnswered(question, body) {
  var plan = question.of;
  if (plan !== overviewPlan || question.turn < plan.answered || !body || !body.planUsage) return;
  plan.answered = question.turn;
  plan.data = body.planUsage;
}

// `opened`: the user opened the line.
async function overviewLoadPlan(opened) {
  if (!overviewChatId()) return;
  var question = overviewPlanAsked();
  try {
    // A chat with nothing in it yet is a 404 that says it too.
    var res = await apiFetch('/api/sessions/' + encodeURIComponent(question.of.chatId) + '/context' + (opened ? '?plan=1' : ''), overviewPlanZone());
    overviewPlanAnswered(question, await res.json());
  } catch (e) { return; /* what was read last stands */ }
  renderOverview();
}

// The Overview opened.
function overviewPlanShown() {
  if (overviewPlan.chatId !== overviewChatId() || Date.now() - overviewPlan.askedAt > OVERVIEW_PLAN_OPEN_TTL_MS) overviewLoadPlan();
}

// While it shows.
function overviewPlanTick() {
  if (overviewPlan.chatId !== overviewChatId() || overviewPlan.meter !== (window.lastContextStatus || null) ||
    Date.now() - overviewPlan.askedAt > (overviewPlan.data && overviewPlan.data.refreshing ? OVERVIEW_PLAN_REFRESHING_MS : OVERVIEW_PLAN_SHOWN_TTL_MS)) overviewLoadPlan();
}

function overviewPlanForget() {
  overviewPlan = overviewNoPlan();
}

function overviewTogglePlan() {
  overviewPlan.open = !overviewPlan.open;
  if (overviewPlan.open) overviewLoadPlan(true);
  renderOverview();
}

if (typeof document !== 'undefined') {
  document.addEventListener('click', function (e) {
    if (e.target && e.target.closest && e.target.closest('[data-overview-plan]')) overviewTogglePlan();
  });
  document.addEventListener('keydown', function (e) {
    if (e.defaultPrevented || (e.key !== 'Enter' && e.key !== ' ') || !e.target || !e.target.matches || !e.target.matches('[data-overview-plan]')) return;
    e.preventDefault();
    overviewTogglePlan();
  });
}
