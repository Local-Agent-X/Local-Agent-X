// ── Chat WS: top-level (non-event) message handlers ──
// Covers msg.type families that are NOT msg.type === 'event': agent-driven
// settings changes, sidebar pin sync, pinned-app iframe reload, and the
// legacy agent-* feed events.

/** Panels that re-read their own state when another tab (or the agent) changed it. */
function refreshChangedPanels(msg) {
  if (msg.settings.manualReports && typeof window.refreshManualReports === 'function') window.refreshManualReports();
  // One chat's own permission setting, or the app's that the others follow (chat-permission.js).
  if ((msg.settings.chatProfile || msg.settings.autonomyProfile) && typeof laxOnPermissionChanged === 'function') laxOnPermissionChanged(msg.settings.chatProfile);
  if (msg.settings.autonomyProfile && typeof showAutonomyProfile === 'function') showAutonomyProfile(msg.settings.autonomyProfile);
  // An app was allowed to talk to the user's agents, or lost that (apps-chat-grants.js).
  if (msg.settings.appChatGrants && typeof decorateAppChatGrants === 'function') decorateAppChatGrants();
  // An app's page was saved from the mockup editor (mockup-editor.js).
  if (msg.settings.apps && typeof loadApps === 'function') loadApps();
  // An app's server was stopped (another tab): the Apps page's list re-reads (apps-dev-servers.js).
  if (msg.settings.devServers && typeof refreshAppDevServers === 'function') refreshAppDevServers();
  // A personal agent was made, changed or removed (another tab): the sidebar's
  // Agents section and the menu in its chat re-read (personal-agents.js).
  if (msg.settings.personalAgents && window.laxPersonalAgents) window.laxPersonalAgents.refresh();
  // A room was made, changed or removed: the hub's and the sidebar's rooms re-read (rooms.js).
  if (msg.settings.rooms && window.laxRooms) window.laxRooms.refresh();
  // A Discord or Slack bot was connected, disconnected or given an owner (settings-bot-channels.js).
  if (msg.settings.botChannels && window.laxBotChannels) window.laxBotChannels.refresh(msg.settings.botChannels);
  // A mailbox was added, renamed or removed (settings-mailboxes.js).
  if (msg.settings.mailboxes && window.laxMailboxes) window.laxMailboxes.refresh();
  // One chat's own model changed (chat-model-pin.js): redraw if it is on screen.
  if (msg.settings.sessionModel && typeof laxOnSessionModelChanged === 'function') laxOnSessionModelChanged(msg.settings.sessionModel);
  if (msg.settings.sessionPrivate && typeof laxOnSessionModelChanged === 'function') laxOnSessionModelChanged(msg.settings.sessionPrivate);
  // The model changed, for one chat or by default: its plan's usage re-reads (side-overview-plan.js).
  if ((msg.settings.sessionModel || msg.settings.provider) && window.laxOverview) window.laxOverview.onModelChanged();
  // A background program was stopped from the Overview (another tab): its list re-reads (side-overview.js).
  if (msg.settings.processes && window.laxOverview) window.laxOverview.refresh();
  if (msg.settings.aiConnections) refreshAiConnections();
}

/** An AI was connected or disconnected (the paired phone, another tab): Settings → AI & Models,
 *  the sidebar's sign-in line and the model picker re-read. */
function refreshAiConnections() {
  for (const read of ['checkSettingsAuth', 'checkAnthropicAuth', 'checkXaiAuth', 'checkAuth', 'refreshProviderPicker']) {
    if (typeof window[read] === 'function') void window[read]();
  }
}

/** Tool Policy toggles → re-sync the DOM state so the settings page reflects
 *  what the agent (or another tab) just flipped. Without this the toggles stay
 *  green even though config.json says off, and the user reasonably asks "is
 *  the agent lying?" Live failure 2026-05-19. */
function repaintToolPolicyToggles(msg) {
  if (typeof setToolPolicyToggle !== 'function') return;
  if ('enableShell' in msg.settings)   setToolPolicyToggle('tp-toggle-shell',   msg.settings.enableShell   !== false);
  if ('enableHttp' in msg.settings)    setToolPolicyToggle('tp-toggle-http',    msg.settings.enableHttp    !== false);
  if ('enableBrowser' in msg.settings) setToolPolicyToggle('tp-toggle-browser', msg.settings.enableBrowser !== false);
  // Panic hotkey broadcasts both kill-switches false on disarm — flip the UI toggles off too.
  if ('enableComputerControl' in msg.settings) setToolPolicyToggle('tp-toggle-computer', msg.settings.enableComputerControl === true);
  if ('enableRemoteControl' in msg.settings) setToolPolicyToggle('tp-toggle-remote', msg.settings.enableRemoteControl === true);
  // Handler mode asking before a send, a purchase or a delete defaults ON.
  if ('handlerAsksFirst' in msg.settings) setToolPolicyToggle('tp-toggle-handler-asks', msg.settings.handlerAsksFirst !== false);
}

function handleSettingsChanged(msg) {
  if (msg.settings.theme && typeof applyTheme === 'function') {
    localStorage.setItem('lax_theme', msg.settings.theme);
    applyTheme(msg.settings.theme);
    // Agent-driven theme changes arrive here (not via toggleTheme), so mirror
    // the choice to the Electron wrapper too — otherwise the renderer flips
    // CSS but the native Windows titleBarOverlay (top-right min/max/X strip)
    // keeps its old color until the user manually toggles theme twice.
    try { window.desktop?.setSetting?.('theme', msg.settings.theme); } catch {}
  }
  // A palette set by the agent, or in another tab: this window repaints with
  // it and the Appearance cards follow.
  if (msg.settings.palette && typeof applyPalette === 'function') {
    localStorage.setItem('lax_palette', msg.settings.palette);
    applyPalette(msg.settings.palette);
    if (typeof refreshAppearanceUI === 'function') refreshAppearanceUI();
  }
  // Provider / model change from agent → force-refresh the status bar's
  // dropdowns so it stops showing the stale previous provider.
  if (msg.settings.provider || msg.settings.model) {
    try { const s = JSON.parse(localStorage.getItem('lax_settings') || '{}');
      if (msg.settings.provider) s.provider = msg.settings.provider;
      if (msg.settings.model) s.model = msg.settings.model;
      localStorage.setItem('lax_settings', JSON.stringify(s)); } catch {}
    _providersCacheTime = 0;
    if (typeof loadProviders === 'function') loadProviders().then(() => updateStatusBar()).catch(() => {});
  }
  // A sidebar list was put in a new order or a chat pinned, here, in another window or on the phone (sidebar-pins.js).
  if (typeof applySidebarSettings === 'function') applySidebarSettings(msg.settings.sidebarOrder, msg.settings.pinnedChats);
  refreshChangedPanels(msg);
  // A local-runtime sweep found a different set (bootstrap-services.ts): the
  // picker re-reads the list, so "Local Models" appears without the user
  // having to switch provider first.
  if (msg.settings.localRuntimesFound) {
    _providersCacheTime = 0;
    if (typeof loadProviders === 'function') loadProviders().then(() => updateStatusBar()).catch(() => {});
  }
  repaintToolPolicyToggles(msg);
  // Voice system switched elsewhere (another window, an API call): this
  // window's cached copy decides which voice list the picker shows, so it
  // follows before the voice itself does. "Keep voice ready" (voice-keep-ready.js)
  // redraws too: its switch, or the voice it is decided for, changed.
  if ('voiceMode' in msg.settings || 'voiceEngine' in msg.settings || 'voiceTier4Provider' in msg.settings || 'voiceSttProvider' in msg.settings || 'voiceKeepReady' in msg.settings) {
    try { const s = JSON.parse(localStorage.getItem('lax_settings') || '{}');
      for (const k of ['voiceMode', 'voiceEngine', 'voiceTier4Provider', 'voiceSttProvider']) if (k in msg.settings) s[k] = msg.settings[k];
      localStorage.setItem('lax_settings', JSON.stringify(s)); } catch { /* corrupt cache: the next page load re-primes it from the server */ }
    if (typeof updateStatusBar === 'function') updateStatusBar(true);
    if (typeof loadVoiceKeepReady === 'function') loadVoiceKeepReady();
  }
  if ('ttsVoice' in msg.settings && typeof adoptSavedVoice === 'function') adoptSavedVoice(msg.settings.ttsVoice);
  // A sidecar's Auto-start switch flipped in another window: this window's
  // cached copy is what its switches read, so it follows and redraws.
  if ('voiceSidecarAutoStart' in msg.settings) {
    try { const s = JSON.parse(localStorage.getItem('lax_settings') || '{}');
      s.voiceSidecarAutoStart = msg.settings.voiceSidecarAutoStart;
      localStorage.setItem('lax_settings', JSON.stringify(s)); } catch { /* corrupt cache: the next page load re-primes it from the server */ }
    const tierId = document.getElementById('cfg-voice-tier')?.value;
    if (tierId && typeof _renderTierStatus === 'function' && typeof getTierById === 'function' && getTierById(tierId)) _renderTierStatus(getTierById(tierId));
  }
  // Developer mode flipped (Settings in another window, or an approved
  // `setting` call): the status-bar badge and the Settings card follow.
  if ('developer_mode' in msg.settings) {
    window._laxDeveloperMode = msg.settings.developer_mode === true;
    if (typeof updateStatusBar === 'function') updateStatusBar(true);
    if (typeof loadToolPolicyToggles === 'function') loadToolPolicyToggles();
  }
  // "Compact at" changed (the agent, or Settings in another window): the
  // Settings field follows so it never shows a value the server isn't using.
  if ('compactAtPercent' in msg.settings) {
    const el = document.getElementById('cfg-compact-at');
    if (el && typeof msg.settings.compactAtPercent === 'number') el.value = msg.settings.compactAtPercent;
  }
  if ('compactAtTokens' in msg.settings) {
    const el = document.getElementById('cfg-compact-at-tokens');
    if (el && typeof msg.settings.compactAtTokens === 'number') el.value = String(msg.settings.compactAtTokens);
  }
  if ('browserMode' in msg.settings && typeof renderBrowserMode === 'function') {
    renderBrowserMode(msg.settings.browserMode);
  }
  if ('skillReviewEnabled' in msg.settings && typeof renderSkillReviewEnabled === 'function') {
    renderSkillReviewEnabled(msg.settings.skillReviewEnabled);
  }
  if ('failureReviewEnabled' in msg.settings && typeof renderFailureReviewEnabled === 'function') {
    renderFailureReviewEnabled(msg.settings.failureReviewEnabled);
  }
  // Watching for you (Settings → Account): the mail watcher's switches and quiet hours.
  if (('mailWatchEnabled' in msg.settings || 'mailWatchLocalOnly' in msg.settings || 'travelWatchEnabled' in msg.settings || 'followUpsEnabled' in msg.settings || 'quietHoursEnabled' in msg.settings
    || 'quietHoursStart' in msg.settings || 'quietHoursEnd' in msg.settings || 'remindBeforeMinutes' in msg.settings) && typeof renderWatchingSettings === 'function') {
    renderWatchingSettings(msg.settings);
  }
  // A calendar was connected or disconnected (another tab): the Calendars card re-reads.
  if (msg.settings.calendars && typeof window.loadConnectedCalendars === 'function') window.loadConnectedCalendars();
  // A skin was turned on or off, or one was changed (another tab, or the
  // agent's skin tool): the window repaints and the My themes list re-reads.
  if (('skin' in msg.settings || msg.settings.skins) && window.laxSkin) window.laxSkin.load();
  // A brand was saved or changed (another tab, or the agent's brand tool through Settings): the Brands tab re-reads.
  if (msg.settings.brands && typeof window.loadBrands === 'function') window.loadBrands();
  // The classifier model pin (Settings → AI & Models → Local Runtimes): the
  // picker repaints from the broadcast value, over the models it last listed.
  if ('localClassifierModel' in msg.settings && typeof renderLocalClassifierModel === 'function') {
    renderLocalClassifierModel(msg.settings.localClassifierModel);
  }
  // Web access (mode + allowed sites) changed from the chat's "Allow & retry"
  // notice or another tab: the Settings section redraws from the broadcast.
  if (msg.settings.egress && typeof renderWebAccess === 'function') {
    renderWebAccess(msg.settings.egress);
  }
  if (msg.settings.dataEgressGuard && typeof renderAccountNumberGuard === 'function') {
    renderAccountNumberGuard(msg.settings.dataEgressGuard);
  }
  // Sandbox status changed: a mode or acknowledgement change, a Windows cage
  // install, or the cage's fence proof landing after start. The section is
  // re-read rather than drawn from the payload, which lacks the cage detail.
  if (msg.settings.sandbox && typeof loadSandboxMode === 'function') {
    loadSandboxMode();
  }
  // The rest of the Tool Policy card (supervised browser, secrecy ladder,
  // strict local-only, UI event bus, deliverable verification, the regression
  // audit target) and the switches its loader paints on other tabs (paid media,
  // provider failover): re-read the card, which draws every one of them.
  if (TOOL_POLICY_CARD_FIELDS.some(k => k in msg.settings) && typeof loadToolPolicyToggles === 'function') {
    loadToolPolicyToggles();
  }
  // The thinking-effort chip on the status bar mirrors settings.reasoningEffort.
  if ('reasoningEffort' in msg.settings) {
    try { const s = JSON.parse(localStorage.getItem('lax_settings') || '{}'); s.reasoningEffort = msg.settings.reasoningEffort; localStorage.setItem('lax_settings', JSON.stringify(s)); } catch {}
    if (typeof updateStatusBar === 'function') updateStatusBar(true);
  }
  // Catalog sections another tab or the agent changed: re-read the list.
  if (msg.settings.plugins && typeof loadPluginBundles === 'function') loadPluginBundles();
  if (msg.settings.secrets && typeof loadSecrets === 'function') loadSecrets();
  if (msg.settings.mcpServers && typeof loadMcpServers === 'function') loadMcpServers();
  // Serving, pairing, a caller or an app's request changed (src/routes/mcp-serve.ts, mcp-serve/serve-enrollment.ts).
  if (msg.settings.mcpServe && typeof loadMcpServe === 'function') loadMcpServe();
  // A mission was created, edited, run, paused or deleted (another tab, the
  // agent): re-read the list, and the open mission's detail with it.
  if (msg.settings.missions && typeof loadCronJobs === 'function') {
    if (typeof selectedJob !== 'undefined' && selectedJob) refreshSelectedCronJob();
    else loadCronJobs();
  }
  // A memory change was undone (another tab, the agent): the Memory changes list re-reads.
  if (msg.settings.memoryChanges && typeof window.refreshMemoryChanges === 'function') window.refreshMemoryChanges();
  // A lesson was kept or discarded (another tab), or the failure review proposed one: the Recurring problems list re-reads.
  if (msg.settings.recurringProblems && typeof window.refreshRecurringProblems === 'function') window.refreshRecurringProblems();
}

// Settings the Tool Policy card draws besides the three kill-switches above;
// src/chat-ws/frames.test.ts holds this list against the keys the server sends.
const TOOL_POLICY_CARD_FIELDS = ['supervisedBrowser', 'browserSecrecy', 'localOnlyMode', 'enableUiEventBus', 'verifyDeliverables', 'regressionAuditProvider', 'regressionAuditModel', 'imageEngine', 'allowPaidMediaApis', 'allowRuntimeFailover', 'workerCodeReview', 'phoneFolderBrowsing'];

function handleSidebarPinsChanged(msg) {
  try {
    _sidebarPins = msg.pins;
    renderSidebarPins();
  } catch(e) { /* app.js not loaded yet — will pick up on next page load */ }
}

// The server's chat list changed: a chat was deleted or erased here, in
// another tab or on the phone, or the agent cleared the Conversations list
// (src/session/remove.ts). The list is kept on the server now, so re-read it
// instead of waiting for the next 30 s sync; a chat that left it drops out of
// the sidebar, and if it was the open one, the chat pane closes.
async function handleChatListChanged() {
  try {
    if (typeof syncChatsFromServer !== 'function') return;
    await syncChatsFromServer();
    if (typeof activeChat !== 'undefined' && activeChat && !chats.some(c => c.id === activeChat.id)) {
      const goneId = activeChat.id;
      activeChat = null;
      try { window.activeChat = null; } catch {}
      try { if (window.showChatContext) window.showChatContext(null); } catch {}
      // The removed chat's draft must not show in the box under no chat.
      try { if (window.laxComposer) window.laxComposer.forgetChat(goneId); } catch {}
      if (typeof renderMessages === 'function') renderMessages();
    } else if (activeChat && activeChat._needsHydrate && !(typeof window.isActive === 'function' && window.isActive(activeChat.id))) {
      // The open chat moved on elsewhere (a turn from the phone ended): show it now.
      await hydrateChat(activeChat);
    }
  } catch (e) { console.warn('[chat-list-changed] failed', e); }
}

// Manifest-generator detects edits under workspace/apps/<name>/ and broadcasts.
// Without this, the pinned-app iframe only refreshed on user click — agents
// editing files in the background were invisible until a manual click/refresh.
function handleAppFilesChanged(msg) {
  try {
    const pinIframe = document.getElementById('pin-iframe');
    if (pinIframe && pinIframe.src) {
      // Match `/apps/<appName>/` anywhere in the iframe URL (post-token, post-cache-bust).
      const needle = '/apps/' + msg.appName + '/';
      if (pinIframe.src.indexOf(needle) !== -1) {
        // Bump the cache-bust timestamp so the iframe refetches
        const url = new URL(pinIframe.src, window.location.origin);
        url.searchParams.set('_t', Date.now().toString());
        pinIframe.src = url.toString();
      }
    }
  } catch(e) { console.warn('[app-files-changed] iframe reload failed', e); }
}

function handleAgentFeedEvent(msg) {
  // Who is working on what changed (chat-agent-feeds-claims.js).
  if (msg.type === 'work_claims_changed') {
    if (typeof refreshWorkClaims === 'function') refreshWorkClaims();
    return;
  }
  // A collab started, moved on a round or ended (chat-collab.js).
  if (msg.type === 'collab_changed') {
    if (window.laxCollab) window.laxCollab.refresh();
    return;
  }
  // One agent asked another for help: the Agents hub shows the hand-off (js/agents/hub.js).
  if (msg.type === 'agent_ask') {
    if (window.laxAgentsHub) window.laxAgentsHub.flow(msg.fromAgentId, msg.toAgentId);
    return;
  }
  if (msg.type === 'workers_snapshot') {
    if (typeof reconcileAgentFeeds === 'function') reconcileAgentFeeds(msg.workers);
  } else if (msg.type === 'agent-spawn' && msg.agentId) {
    // parentAgentId rides the agent-spawn event (invoke.ts → handler-events.ts).
    // Stamp it as the card's parentOpId so a child spawned by another card (e.g.
    // an auto-build chunk runner under its orchestrator, whose card id === that
    // parent op id) nests under it. null (a chat-spawned agent with no worker
    // parent) → parentOpId undefined → the card renders as a root, unchanged.
    // A personal agent's run shows on its row in the sidebar (personal-agents.js).
    if (window.laxPersonalAgents) window.laxPersonalAgents.refreshSoon();
    if (typeof addAgentFeed === 'function') addAgentFeed({ id: msg.agentId, name: msg.name, role: msg.role, status: msg.status || 'working', currentTask: msg.task, parentOpId: msg.parentAgentId || undefined, chatId: msg.parentSessionId || undefined });
  } else if (msg.type === 'agent-update' && msg.agentId) {
    // Only what an update carries: the whole frame put its own type,
    // "agent-update", on the card as the card's type and label.
    var upd = {};
    if (msg.status) upd.status = msg.status;
    if (typeof msg.totalTokens === 'number') upd.totalTokens = msg.totalTokens;
    // The server's word that the run is alive while it shows nothing: its
    // model was handed the turn, or is still writing a tool call. Left off
    // this list, both were sent and never arrived, and a worker read
    // "stalled" through a five-minute model reply.
    if (typeof msg.lastActivityMs === 'number') upd.lastActivityMs = msg.lastActivityMs;
    if (msg.awaitingModel === true) upd.awaitingModel = true;
    // What a run the scheduler has not started waits for ("the GPU"); '' once it runs (agent-heartbeat.ts).
    if (typeof msg.queuedFor === 'string') upd.queuedFor = msg.queuedFor;
    if (msg.mergeUndo === 'undo' || msg.mergeUndo === 'redo') upd.mergeUndo = msg.mergeUndo;
    if (typeof updateAgentFeed === 'function') updateAgentFeed(msg.agentId, upd);
  } else if (msg.type === 'agent-output' && msg.agentId) {
    if (typeof updateAgentFeed === 'function') updateAgentFeed(msg.agentId, { output: msg.output });
  } else if (msg.type === 'agent-complete' && msg.agentId) {
    if (typeof updateAgentFeed === 'function') {
      var parent = typeof agentFeedsData !== 'undefined' && agentFeedsData[msg.parentAgentId];
      if (parent && parent.type === 'orchestrator' && msg.success === false) {
        updateAgentFeed(parent.id, { output: '\n' + (msg.displayName || msg.name || 'Build worker') +
          ' did not finish: ' + (msg.result || 'No worker report.').slice(0, 500) + '\n' });
      }
      // success is tri-state: true → succeeded, false → failed, absent →
      // completed with UNKNOWN status. The server records "succeeded" for
      // absent (handler-events-agent-result.ts) and its chat row says
      // "completed" — so only an explicit false may paint the card failed.
      // `msg.success ? … : 'failed'` showed every status-less completion
      // as a failure the server disagreed with.
      updateAgentFeed(msg.agentId, { status: msg.success === false ? 'failed' : 'succeeded', output: msg.result ? '[Result] ' + msg.result.slice(0, 8000) : '' });
      // A failed agent's card stays until it is dismissed: it went away after
      // 10 s with the only copy of why it failed (2026-12-11).
      // A merge that can be undone keeps its card too: the Undo is on it.
      var done = typeof agentFeedsData !== 'undefined' && agentFeedsData[msg.agentId];
      if (msg.success !== false && !(done && done.mergeUndo)) setTimeout(function() { if (typeof removeAgentFeed === 'function') removeAgentFeed(msg.agentId); }, 10000);
    }
    routeAgentCompleteToChat(msg);
    if (window.laxPersonalAgents) window.laxPersonalAgents.refreshSoon();
  }
}

// Where an agent-complete report belongs. Pure (no globals) so the decision
// is unit-testable without a DOM — test/chat-ws-agent-complete-routing.test.ts.
// The server broadcast (handler-events-agent-result.ts) carries `sessionId`
// (string, "" when the spawn had no parent session) and `parentAgentId`
// (string | null).
//   parentAgentId set → a child of another run (auto-build chunk/retry/
//                       preflight/scenario-fix worker under its orchestrator
//                       op, or an agent woken BY another agent via
//                       agent_wakeup / escalation / issue_update). Its parent
//                       consumes the result; the sidebar card is the only
//                       surface. Never chat, never a desktop notification.
//                       (Every chunk runner's STATUS/DONE_WHEN block used to
//                       land in the open chat this way.)
//   sessionId === active → render live into the open view + store on it.
//   sessionId names another chat → store on that chat only, no render.
//   sessionId "" → the spawn had no parent session (chat-driven wakeups,
//                       the watchdog's escalations, the agents/templates
//                       route — all parentAgentId null). The
//                       server persists no chat row for these, so neither do
//                       we: card update only, no notification. Product
//                       consequence: the templates route loses its transient
//                       chat echo — which vanished on the next server-wins
//                       hydrate anyway.
//   sessionId key absent → a server that predates the field: legacy append
//                       to the open chat, whatever it is.
function agentCompleteRouting(msg, activeChatId) {
  if (msg.parentAgentId) return { render: false, store: null, notify: false };
  if (!('sessionId' in msg)) return { render: true, store: activeChatId || null, notify: true };
  var sid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
  if (!sid) return { render: false, store: null, notify: false };
  if (sid === activeChatId) return { render: true, store: sid, notify: true };
  return { render: false, store: sid, notify: true };
}

// Exactly the row the server persists into the session — the canonical
// format lives in src/server/handler-events-agent-result.ts
// (agentCompleteChatRow: `**Agent <name> completed|failed:**\n\n<result>`,
// "failed" iff success === false, null when result is empty). This file
// can't import it (classic browser global-script), so
// test/chat-ws-agent-complete-routing.test.ts runs both builders over the
// full success × result matrix and asserts byte-identical output — drift
// breaks CI. Byte-identical content is what lets the next hydrate classify
// the server copy as 'skip' (_hydrateRepaintMode compares role + content)
// instead of a full repaint that silently swapped the row — so no ✅/❌
// prefix, and no synthesized 'Done.' body for an empty result (the server
// persists nothing then, and a client-only row would vanish on reload).
// Full result, no cap: normal assistant replies render full-length
// (addMessageEl applies no limit), and the old 5000-char cap clipped long
// research/planning outputs AND persisted the clipped copy, so a reload
// lost the tail permanently.
function buildAgentCompleteRow(msg) {
  var result = typeof msg.result === 'string' ? msg.result : '';
  if (!result) return null;
  var label = 'Agent ' + (msg.name || msg.agentId || '') + (msg.success === false ? ' failed' : ' completed');
  return '**' + label + ':**\n\n' + result;
}

// A stored agent report row (the format above). It stays in the chat's
// messages so the model reads it in its history, but it is never drawn: the
// report is the model's input, and the agent's sidebar card is the user's
// surface. Drawn, every spawned agent's report landed under the chat's step
// list and buried the run the user was following (2026-11-24).
var AGENT_REPORT_ROW = /^\*\*Agent [\s\S]+? (?:completed|failed):\*\*\n\n/;
function isAgentReportRow(msg) {
  return !!msg && msg.role === 'assistant' && typeof msg.content === 'string' && AGENT_REPORT_ROW.test(msg.content);
}

function routeAgentCompleteToChat(msg) {
  var active = (typeof activeChat !== 'undefined' && activeChat) ? activeChat : null;
  var route = agentCompleteRouting(msg, active ? active.id : null);
  if (!route.render && !route.store) return;
  var agentMsg = buildAgentCompleteRow(msg);
  // Empty result → the server persisted no chat row (evt.result gate), so
  // neither render nor store one; the sidebar card still reports completion.
  if (agentMsg === null) return;
  // Stored, never drawn (isAgentReportRow).
  var chat = null;
  if (route.store) {
    if (active && active.id === route.store) chat = active;
    else if (typeof chats !== 'undefined' && Array.isArray(chats)) chat = chats.find(function(c) { return c && c.id === route.store; }) || null;
  }
  if (!chat || !Array.isArray(chat.messages)) return;
  // The server persists this same row into the session. There is no message
  // id, so hydrateChat can't dedupe by id — it replaces chat.messages
  // wholesale unless the local copy is newer/longer (keptLocal). Identical
  // content makes the later hydrate a no-op for this row: no duplicate, no swap.
  chat.messages.push({ role: 'assistant', content: agentMsg });
  if (route.render) {
    // Active chat: bump updatedAt (status quo) — local stays authoritative on
    // the next hydrate, and the active chat holds the full history.
    chat.updatedAt = Date.now();
  } else {
    // Another chat: do NOT bump updatedAt. A non-active chat is often a
    // metadata stub (messages: []), and hydrateChat keeps the LOCAL copy
    // whenever chat.updatedAt is newer than the server's — a bumped stub
    // would replace the full server history with this one row. Flag it so
    // the next select re-fetches server truth (which already has the row).
    chat._needsHydrate = true;
  }
  if (typeof saveChats === 'function') saveChats();
}
