// ── Putting your agents in your own order ──
//
// Drag an agent in the sidebar's Agents list or on the Agents hub (or press
// Alt+↑ / Alt+↓ on it) to move it; the new order is saved on the desktop
// (POST /api/personal-agents/order, src/agents/personal-order.ts), so the
// sidebar, the hub and the phone all list your agents that way.
//
// External deps: apiFetch (shared-api.js); laxPersonalAgents (personal-agents.js).

var laxAgentOrder = (function () {
  function idsIn(container, selector) {
    return Array.prototype.map.call(container.querySelectorAll(selector), function (el) { return el.dataset.agentId; }).filter(Boolean);
  }

  function save(ids) {
    if (typeof apiFetch !== 'function' || ids.length === 0) return;
    apiFetch('/api/personal-agents/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids }) })
      .then(function () { if (window.laxPersonalAgents) window.laxPersonalAgents.refresh(); })
      .catch(function () { /* the list is read again on the next change; the old order shows meanwhile */ });
  }

  /** Is the pointer past the middle of `over`, along the way the items run (across for a grid, down for a list)? */
  function pastMiddle(e, over, across) {
    var r = over.getBoundingClientRect();
    return across ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
  }

  /**
   * Let the items `selector` in `container` (each with data-agent-id) be
   * dragged into a new order. `across`: they run in rows, like the hub's
   * cards. Wiring twice is harmless.
   */
  function wire(container, selector, across) {
    if (!container || container._agentOrderWired) return;
    container._agentOrderWired = true;
    var dragging = null;
    container.addEventListener('dragstart', function (e) {
      var item = e.target.closest && e.target.closest(selector);
      if (!item) return;
      dragging = item;
      item.classList.add('agent-dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', item.dataset.agentId); } catch (err) { /* some drags carry no data */ }
    });
    container.addEventListener('dragover', function (e) {
      if (!dragging) return;
      var over = e.target.closest && e.target.closest(selector);
      e.preventDefault();
      if (!over || over === dragging) return;
      container.insertBefore(dragging, pastMiddle(e, over, across) ? over.nextSibling : over);
    });
    container.addEventListener('drop', function (e) { if (dragging) e.preventDefault(); });
    container.addEventListener('dragend', function () {
      if (!dragging) return;
      dragging.classList.remove('agent-dragging');
      dragging = null;
      save(idsIn(container, selector));
    });
    // From the keyboard: Alt+↑ / Alt+↓ (or ← / → on the hub) moves the focused agent.
    container.addEventListener('keydown', function (e) {
      if (!e.altKey) return;
      var item = e.target.closest && e.target.closest(selector);
      if (!item) return;
      var back = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
      var forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
      if (!back && !forward) return;
      var items = Array.prototype.slice.call(container.querySelectorAll(selector));
      var at = items.indexOf(item);
      var to = back ? at - 1 : at + 1;
      if (to < 0 || to >= items.length) return;
      e.preventDefault();
      var ids = items.map(function (el) { return el.dataset.agentId; });
      ids.splice(to, 0, ids.splice(at, 1)[0]);
      save(ids);
    });
  }

  /** Make one item draggable and say how to move it. */
  function mark(item, agentId) {
    item.draggable = true;
    item.dataset.agentId = agentId;
    item.setAttribute('aria-description', 'Drag, or press Alt and an arrow key, to move it in your order');
  }

  return { wire: wire, mark: mark };
})();
