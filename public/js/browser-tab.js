// Browser sidebar controller. Electron renders the native WebContentsView;
// this module owns its bounds, visibility, navigation UI, and tab switching.
// Outside the desktop app the same bridge is browser-live-bridge.js: a live
// picture of the browser the server runs, drawn in this page (bridge.inPage).
(function () {
	var bridge = (window.desktop && window.desktop.browser) || window.laxLiveBrowser || null;
	var tabShown = false;
	var lastVisible = null; // dedup setVisible IPC; null = never sent
	var lastBoundsKey = null; // dedup setBounds IPC
	// Multi-view switcher state. selectedViewId is the view whose nav-state fills
	// the address bar (and the highlighted pill); it follows the user's switches
	// and adopts the first view main reports. switcherTimer polls the pool for
	// new/closed views (e.g. an agent spinning up a per-profile view) only while
	// the tab is actually shown — no background polling.
	var selectedViewId = null;
	// Keep polling from undoing an optimistic selection while switch IPC settles.
	var pendingSwitchId = null;
	var switchGeneration = 0;
	var switcherTimer = null;
	var SWITCHER_POLL_MS = 2000;
	// Last main-frame load failure of the SELECTED view (from nav-state), or
	// null. While set, the native view hides and the anchor renders an error
	// card — without this a dead local server is just a silent white pane.
	var loadError = null;
	// Which failure of which view the card shows: two tabs can fail on the same
	// address, and each needs its own card (its Proceed button, its deny reason).
	var loadErrorKey = '';
	// True while the SELECTED view is mid-load — the toolbar ↻ becomes ✕/Stop.
	var selectedLoading = false;

	function panelCollapsed() {
		var panel = document.getElementById('agent-feeds');
		return !panel || panel.classList.contains('collapsed');
	}

	// Visibility rule: the native overlay may only be visible while the
	// Browser tab is the active tab AND the side panel is open AND the
	// document is visible (minimize/hidden-tab flips visibilityState to
	// "hidden", which covers "hide on blur only when minimized" — plain
	// blur keeps the page visible so co-drive works while unfocused).
	function shouldShow() {
		return !!bridge && tabShown && !panelCollapsed() &&
			document.visibilityState === 'visible' && (!loadError || !!bridge.inPage);
	}

	// Occlusion probe grid — extracted to browser-occlusion.js (loaded just
	// before this file, same pattern as browser-error-card.js). Missing script
	// → treat as unoccluded.
	function anchorOccluded(anchor, rect) {
		var occ = window.laxBrowserOcclusion || null;
		return !!occ && occ.anchorOccluded(anchor, rect);
	}

	// Selection changed → tell the find/zoom module (browser-find.js) so it
	// drops a stale find session and reapplies the view's stored zoom factor,
	// and the permission bar (browser-permission-bar.js) so it shows the
	// selected tab's notices.
	function noteViewSelected(viewId) {
		if (window.laxBrowserFind && viewId) window.laxBrowserFind.onViewSelected(viewId);
		if (window.laxBrowserPermissionBar && viewId) window.laxBrowserPermissionBar.onViewSelected(viewId);
	}

	// IPC invokes can reject during shutdown races (bridge torn down while a
	// sync is in flight) — swallow instead of unhandled-rejection noise.
	function swallow() {}

	function sync() {
		if (!bridge) return;
		var visible = shouldShow();
		var rect = null;
		if (visible) {
			var anchor = document.getElementById('browser-view-anchor');
			rect = anchor ? anchor.getBoundingClientRect() : null;
			// A zero-size anchor (mid-layout, display:none race) means there is
			// nowhere to draw — hide rather than report degenerate 0-bounds.
			if (!rect || rect.width < 1 || rect.height < 1) visible = false;
			// Drawn in this page, it stacks under an overlay by itself.
			else if (!bridge.inPage && anchorOccluded(anchor, rect)) visible = false;
		}
		if (visible && rect) {
			// Rect is (zoom-scaled) CSS px relative to the viewport; main
			// converts it to window DIPs with the current content zoom factor
			// (browser-ipc.ts). Only report changed bounds — the body-wide
			// observer re-runs sync on unrelated DOM churn.
			var key = Math.round(rect.left) + ',' + Math.round(rect.top) + ',' +
				Math.round(rect.width) + ',' + Math.round(rect.height);
			if (key !== lastBoundsKey) {
				lastBoundsKey = key;
				Promise.resolve(bridge.setBounds({
					x: Math.round(rect.left),
					y: Math.round(rect.top),
					width: Math.round(rect.width),
					height: Math.round(rect.height),
				})).catch(swallow);
			}
		}
		if (visible !== lastVisible) {
			Promise.resolve(bridge.setVisible(visible)).catch(swallow);
			lastVisible = visible;
		}
	}

	// Observer callbacks coalesce into one sync per frame — the body-wide
	// mutation observer would otherwise sync on every streamed chat chunk.
	var syncQueued = false;
	function scheduleSync() {
		if (syncQueued) return;
		syncQueued = true;
		var raf = window.requestAnimationFrame || function (cb) { setTimeout(cb, 16); };
		raf(function () { syncQueued = false; sync(); });
	}

	// ── Multi-view tab strip ─────────
	// The pool may hold several views: the user's own foreground view plus any
	// agent-driven per-(session,profile) views. Rendering + selection
	// reconciliation live in browser-tab-strip.js (window.laxBrowserTabStrip,
	// loaded just before this file); this module owns the state and the bridge.

	function refreshSwitcher() {
		if (!bridge || !bridge.listViews) return Promise.resolve();
		return Promise.resolve(bridge.listViews()).then(function (views) {
			var strip = window.laxBrowserTabStrip || null;
			if (!strip) return views; // strip script missing → no UI, state intact
			// Follow main's retargets: on first paint adopt the attached (or
			// first) view; afterwards, if main auto-surfaced a different view
			// (attached flipped under us), re-adopt it and refill the nav UI
			// from its pool entry — otherwise the address bar + active pill
			// keep naming the OLD view while back/fwd/reload drive the new one.
			var adopted = pendingSwitchId ? null : strip.reconcileSelection(views, selectedViewId);
			if (adopted) {
				var changed = adopted.viewId !== selectedViewId;
				selectedViewId = adopted.viewId;
				if (changed) noteViewSelected(adopted.viewId);
				// updateNavUI's edited-text guard keeps a mid-typed URL intact.
				if (changed) {
					updateNavUI({ viewId: adopted.viewId, url: adopted.url || '' });
					// The pool entry has no history state, and an IDLE view never
					// pushes another nav-state — without this fetch, back/fwd stay
					// wrongly disabled until the next navigation event. Main's
					// currentViewId is already retargeted, so getNavState() is
					// the full state of exactly this view.
					if (bridge.getNavState) {
						Promise.resolve(bridge.getNavState()).then(function (state) {
							if (state && state.viewId === selectedViewId) updateNavUI(state);
						}).catch(swallow);
					}
				}
			}
			strip.render(views, {
				slot: document.getElementById('browser-view-switcher-slot'),
				selectedViewId: selectedViewId,
				onSelect: switchTo,
				onNewTab: newTab,
				// Only offer ✕ when the bridge can actually close (real desktop);
				// a bridge without closeView renders pills unchanged.
				onClose: (bridge.closeView ? closeTab : null),
			});
			return views;
		}).catch(swallow);
	}

	// ✕ on a pill: close the view main-side, then re-list. When the closed tab
	// was the current one main falls back to the chat's home view, and that
	// view's push came while the closed tab was still selected, so it was
	// dropped: ask for the current view's state and let it fill the whole bar.
	// Asking, not reading the list: a tab closed under its error card leaves
	// nothing attached there, and the last tab leaves nothing at all.
	// Agent views close recoverably — main tells the server child so the owning
	// backend recreates the view on the agent's next op.
	function closeTab(viewId) {
		if (!bridge || !bridge.closeView) return;
		Promise.resolve(bridge.closeView(viewId)).then(function (closed) {
			if (!closed || selectedViewId !== viewId) return;
			return Promise.resolve(bridge.getNavState()).then(function (state) {
				if (selectedViewId !== viewId) return; // another tab was picked meanwhile
				selectedViewId = null;
				updateNavUI(state);
			});
		}).then(refreshSwitcher).catch(swallow);
	}

	function switchTo(viewId) {
		if (!bridge || !bridge.switchView) return;
		var generation = ++switchGeneration;
		pendingSwitchId = viewId;
		selectedViewId = viewId; // optimistic — pill highlights immediately
		refreshSwitcher();
		Promise.resolve(bridge.switchView(viewId)).then(function (state) {
			if (generation !== switchGeneration) return;
			pendingSwitchId = null;
			// Notify AFTER the switch settles: the find/zoom module reapplies the
			// stored zoom via the command surface, which acts on main's (now
			// switched) current view.
			if (state) {
				updateNavUI(state);
				noteViewSelected(viewId);
			} else {
				// The target vanished while switching. Drop the optimistic
				// selection and let the pool re-adopt the actual attached view.
				selectedViewId = null;
			}
			refreshSwitcher();
		}).catch(function (error) {
			if (generation !== switchGeneration) return;
			pendingSwitchId = null;
			selectedViewId = null;
			console.error('[browser-tab] failed to switch view', viewId, error);
			refreshSwitcher();
		});
	}

	// "+" button: mint a fresh user tab, adopt it, and mirror its nav state.
	// An optional url loads immediately in the new tab (chat-link-open.js);
	// the strip's "+" click handler passes no argument, and a stray event
	// object must not become a load target.
	function newTab(url) {
		if (!bridge || !bridge.newTab) return;
		var target = (typeof url === 'string' && url) ? url : undefined;
		Promise.resolve(bridge.newTab(target)).then(function (state) {
			if (state) {
				selectedViewId = state.viewId;
				updateNavUI(state);
				noteViewSelected(state.viewId);
			}
			refreshSwitcher();
		}).catch(swallow);
	}

	function startSwitcherPolling() {
		if (switcherTimer || !bridge || !bridge.listViews) return;
		switcherTimer = setInterval(refreshSwitcher, SWITCHER_POLL_MS);
		refreshSwitcher();
	}

	function stopSwitcherPolling() {
		if (switcherTimer) { clearInterval(switcherTimer); switcherTimer = null; }
	}

	// Error card in the anchor while the selected view's last load failed. The
	// native view is hidden by shouldShow() so the card is actually visible.
	// Rendering — including the deny-reason lookup for egress-blocked loads —
	// lives in browser-error-card.js (window.laxBrowserErrorCard, loaded just
	// before this file); this module owns the state and the retry action.
	function renderLoadError() {
		var card = window.laxBrowserErrorCard || null;
		if (!card) return; // card script missing → no card, state intact
		card.render(loadError, {
			viewId: selectedViewId,
			// Retry re-navigates to the failed URL — reload() on a navigation
			// that never committed can no-op.
			onRetry: function (url) {
				if (!bridge) return;
				if (url) bridge.navigate(url);
				else bridge.reload();
			},
			onProceed: function () {
				if (bridge && bridge.proceedPastCertificate) bridge.proceedPastCertificate(selectedViewId);
			},
		});
	}

	// ── Address field ─────────
	// pageAddress is the selected view's real address, from its last nav-state:
	// the one source for every fill and restore. The text counts as edited while
	// it differs from what was last put there, so focus alone protects nothing.
	var pageAddress = '';
	var filledText = '';

	function addressInput() { return document.getElementById('browser-url-input'); }

	function addressEdited(input) {
		return document.activeElement === input && input.value !== filledText;
	}

	// Put the page's address in the field. A focused field that was selected
	// whole stays selected whole, so typing still replaces it; otherwise the
	// caret goes where the browser puts it.
	function fillAddress(input) {
		if (input.value !== pageAddress) {
			var focused = document.activeElement === input;
			var all = focused && input.value !== '' &&
				input.selectionStart === 0 && input.selectionEnd === input.value.length;
			input.value = pageAddress;
			if (all) input.setSelectionRange(0, input.value.length);
		}
		filledText = input.value;
	}

	function onAddressKey(e) {
		// Text the script put there may be an address the agent chose: not typed.
		if (e.key === 'Enter') { e.preventDefault(); navigateFromInput(e.target.value !== filledText); }
		// Escape drops the edit and keeps the focus, the address selected.
		else if (e.key === 'Escape') {
			fillAddress(e.target);
			e.target.setSelectionRange(0, e.target.value.length);
		}
	}

	function updateNavUI(state) {
		if (!state) return;
		// Tagged nav-state: only the currently shown view drives the address bar.
		// Adopt the first view we hear about if nothing is selected yet.
		if (state.viewId) {
			if (selectedViewId == null) { selectedViewId = state.viewId; noteViewSelected(state.viewId); }
			// Per-pill spinner: EVERY tagged push feeds the strip (background views
			// load too), so this runs before the selected-view filter below.
			var strip = window.laxBrowserTabStrip;
			if (strip && strip.noteNavState) strip.noteNavState(state);
			if (state.viewId !== selectedViewId) return;
		}
		// Failure state: track it, repaint the card, and re-run the visibility
		// rule (the native view hides while the card is up, returns on recovery).
		var err = state.loadError || null;
		var errKey = err ? selectedViewId + '|' + err.url + '|' + err.code : '';
		if (errKey !== loadErrorKey) {
			loadErrorKey = errKey;
			loadError = err;
			renderLoadError();
			sync();
		}
		var input = addressInput();
		var back = document.getElementById('browser-nav-back');
		var fwd = document.getElementById('browser-nav-fwd');
		var reload = document.getElementById('browser-nav-reload');
		pageAddress = state.url || '';
		if (window.laxPageCopy) window.laxPageCopy.browserAt(pageAddress);
		// Don't clobber the URL the user is mid-typing; leaving the field restores.
		if (input && !addressEdited(input)) fillAddress(input);
		if (back) back.disabled = !state.canGoBack;
		if (fwd) fwd.disabled = !state.canGoForward;
		// Selected view loading + bridge.stop → ↻ flips to ✕ (click = stop, see
		// the reload export); an OLD bridge without stop keeps the Loading… title.
		selectedLoading = !!state.loading && !state.loadError;
		var stoppable = selectedLoading && !!(bridge && bridge.stop);
		if (reload) { reload.textContent = stoppable ? '✕' : '↻'; reload.title = stoppable ? 'Stop' : (state.loading ? 'Loading…' : 'Reload'); }
	}

	// This machine: the only hosts that default to http://.
	var THIS_MACHINE = /^(?:localhost|.+\.localhost|\[::1\]|127(?:\.\d+){3})$/;
	// Schemes whose own text can be all digits ("tel:911"), so never a host.
	var DIGIT_SCHEME = /^(?:tel|sms|mailto):/i;

	// Address-bar text → URL. "name:digits" is a host and port, not a scheme;
	// anything else with a scheme (https:, about:, …) passes through untouched.
	// The parsed URL names the host, so "localhost:3000@evil.com" is not local.
	function addressToUrl(text) {
		var hostPort = !DIGIT_SCHEME.test(text) && /^[^\s:/?#@\\]+:\d+(?:[/?#\\]|$)/.test(text);
		var asHttp = null;
		try { asHttp = new URL('http://' + text); } catch (_) { /* no host in it: null says so below */ }
		if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) && !(hostPort && asHttp)) return text;
		var local = asHttp && !asHttp.username && THIS_MACHINE.test(asHttp.hostname);
		return (local ? 'http://' : 'https://') + text;
	}

	// typed: the user edited the address bar and submitted it. Only that may earn "Proceed"
	// past a bad certificate (desktop/src/browser-cert-proceed.ts); a library
	// entry or a Retry may name an address the agent chose.
	function navigateFromInput(typed) {
		if (!bridge) return;
		var input = addressInput();
		if (!input) return;
		var url = (input.value || '').trim();
		if (!url) return;
		url = addressToUrl(url);
		input.value = url;
		filledText = input.value; // submitted, no longer an edit: the next nav-state refills it
		if (typed === true && bridge.navigateTyped) bridge.navigateTyped(url);
		else bridge.navigate(url);
	}

	function showPlaceholder() {
		var anchor = document.getElementById('browser-view-anchor');
		if (anchor) {
			anchor.innerHTML = '<div class="artifacts-empty">Browser is available in the desktop app only</div>';
		}
		var bar = document.getElementById('browser-address-bar');
		if (bar) bar.style.display = 'none';
	}

	function init() {
		if (!bridge) {
			showPlaceholder();
			return;
		}
		var input = addressInput();
		if (input) {
			input.addEventListener('keydown', onAddressKey);
			// Also fires when the user clicks into the page (a native view).
			input.addEventListener('blur', function () { fillAddress(input); });
		}
		bridge.onNavState(updateNavUI);
		Promise.resolve(bridge.getNavState()).then(updateNavUI).catch(function () {});
		// Pool-change poke (create/close/attach-flip, incl. main auto-surfacing
		// an agent view): re-list immediately — refreshSwitcher also re-adopts
		// the attached view. The 2s poll below stays as fallback while shown.
		if (bridge.onViewsChanged) bridge.onViewsChanged(function () {
			refreshSwitcher().then(function (views) {
				if (window.laxBrowserSessionBind) window.laxBrowserSessionBind.apply(views);
			}).catch(swallow);
		});
		// Agent opened a website while the user wasn't watching a real page:
		// bring the Browser tab up so the agent's browsing is visible. Open the
		// right rail if collapsed, then flip it to BROWSER — same seam the local
		// -service-link handler (shared-dom.js) uses. onTabShown attaches the
		// native view, so this is also what makes the retargeted view paint.
		if (bridge.onAgentSurfaced) bridge.onAgentSurfaced(function () {
			if (typeof agentFeedsOpen !== 'undefined' && !agentFeedsOpen &&
				typeof toggleAgentFeeds === 'function') toggleAgentFeeds();
			if (typeof switchSidePanelTab === 'function') switchSidePanelTab('browser');
		});
		refreshSwitcher();
		// Rect changes: panel resize drag, window resize, layout shifts —
		// the ResizeObserver on the anchor catches all of them without
		// touching chat-agent-feeds-resize.js.
		var anchor = document.getElementById('browser-view-anchor');
		if (anchor && typeof ResizeObserver !== 'undefined') {
			new ResizeObserver(scheduleSync).observe(anchor);
		}
		window.addEventListener('resize', scheduleSync);
		if (typeof MutationObserver !== 'undefined') {
			// Panel open/collapse toggles class "collapsed" on #agent-feeds
			// (chat-agent-feeds.js) — observe the class attribute.
			var panel = document.getElementById('agent-feeds');
			if (panel) {
				new MutationObserver(scheduleSync)
					.observe(panel, { attributes: true, attributeFilter: ['class'] });
			}
			// Overlays (global search, shortcuts, agent detail, modals) are
			// appended to / class-toggled under body — watch childList +
			// class/style so open/close re-runs the occlusion probe.
			// rAF-coalesced above, so DOM churn costs one sync per frame.
			new MutationObserver(scheduleSync).observe(document.body, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ['class', 'style'],
			});
		}
		// Minimize / hidden window → visibilityState "hidden" → overlay hides.
		document.addEventListener('visibilitychange', sync);
		window.addEventListener('blur', sync);
		window.addEventListener('focus', sync);
	}

	window.laxBrowserTab = {
		onTabShown: function () { tabShown = true; sync(); startSwitcherPolling(); },
		onTabHidden: function () {
			tabShown = false; sync(); stopSwitcherPolling();
			if (window.laxBrowserFind) window.laxBrowserFind.onPaneHidden();
		},
		sync: sync,
		goBack: function () { if (bridge) bridge.goBack(); },
		goForward: function () { if (bridge) bridge.goForward(); },
		// Toolbar ↻/✕ click: stop mid-load (mirrors updateNavUI's flip), else reload.
		reload: function () { if (bridge) { if (selectedLoading && bridge.stop) bridge.stop(); else bridge.reload(); } },
		navigateFromInput: function () { navigateFromInput(false); },
		// Exposed for the switcher/strip tests + programmatic refresh.
		refreshSwitcher: refreshSwitcher,
		switchTo: switchTo,
		// The view whose nav-state fills the toolbar — read by the session-bind
		// module to decide whether the panel already shows the bound chat.
		getSelectedViewId: function () { return selectedViewId; },
		newTab: newTab,
		// Chat links (chat-link-open.js): open url as a fresh USER tab and
		// raise the Browser panel so the page is actually visible.
		openUrl: function (url) {
			if (typeof switchSidePanelTab === 'function') switchSidePanelTab('browser');
			newTab(url);
		},
	};

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init, { once: true });
	} else {
		init();
	}
})();
