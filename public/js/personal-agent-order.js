// ── Putting your agents in your own order ──
//
// Drag an agent in the sidebar's Agents list or on the Agents hub (or press
// Alt+↑ / Alt+↓ on it) to move it (drag-order.js); the new order is saved on
// the desktop (POST /api/personal-agents/order, src/agents/personal-order.ts),
// so the sidebar, the hub and the phone all list your agents that way.
//
// External deps: laxDragOrder (drag-order.js); apiFetch (shared-api.js);
// laxPersonalAgents (personal-agents.js).

var laxAgentOrder = (function () {
  function save(ids) {
    if (typeof apiFetch !== 'function' || ids.length === 0) return;
    apiFetch('/api/personal-agents/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids }) })
      .then(function () { if (window.laxPersonalAgents) window.laxPersonalAgents.refresh(); })
      .catch(function () { /* the list is read again on the next change; the old order shows meanwhile */ });
  }

  /** Let the items `selector` in `container` (each with data-agent-id) be moved
   *  into a new order. `across`: they run in rows, like the hub's cards. */
  function wire(container, selector, across) {
    laxDragOrder.wire(container, selector, across, function (rows, row, list, changed) {
      if (changed) save(rows.map(function (el) { return el.dataset.agentId; }));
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
