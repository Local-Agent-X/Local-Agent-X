// ── Dragging the rows of a list into a new order ──
//
// Shared by the agents (personal-agent-order.js) and the sidebar's projects,
// folders and chats (sidebar-order.js). A row moves among the rows beside it
// and nowhere else: one container can hold many lists, lists inside rows
// included, and a row never leaves its own.
//
// What is dragged is never text: dropped on the message box it types nothing.

var laxDragOrder = (function () {
  var dragging = null;

  /** Is the pointer past the middle of `over`, along the way the rows run (across for a grid, down for a list)? */
  function pastMiddle(e, over, across) {
    var r = over.getBoundingClientRect();
    return across ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
  }

  /** The rows of one list, in the order they stand. */
  function rowsOf(list, selector) {
    return Array.prototype.filter.call(list.children, function (el) { return el.matches(selector); });
  }

  /** The row of `list` that `target` is in: a row inside that row counts as it. */
  function rowIn(list, target, selector) {
    var row = target.closest && target.closest(selector);
    while (row && row.parentNode !== list) row = row.parentNode && row.parentNode.closest ? row.parentNode.closest(selector) : null;
    return row || null;
  }

  function same(a, b) {
    return a.length === b.length && a.every(function (x, i) { return x === b[i]; });
  }

  /**
   * Let the rows `selector` under `container` be dragged among the rows beside
   * them, or moved with Alt and an arrow key. `across`: they run in rows, like
   * the Agents hub's cards. `moved(rows, row, list)` gets a list's rows in
   * their new order. Wiring twice is harmless.
   */
  function wire(container, selector, across, moved) {
    if (!container || container._dragOrderWired) return;
    container._dragOrderWired = true;
    var before = [];
    container.addEventListener('dragstart', function (e) {
      var row = e.target.closest && e.target.closest(selector);
      if (!row) return;
      dragging = row;
      before = rowsOf(row.parentNode, selector);
      row.classList.add('order-dragging');
      if (!e.dataTransfer) return;
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('application/x-lax-order', ''); } catch (err) { /* some drags carry no data */ }
    });
    container.addEventListener('dragover', function (e) {
      if (!dragging || !container.contains(dragging)) return;
      var list = dragging.parentNode;
      if (!list.contains(e.target)) return;
      e.preventDefault();
      var over = rowIn(list, e.target, selector);
      if (!over || over === dragging) return;
      list.insertBefore(dragging, pastMiddle(e, over, across) ? over.nextSibling : over);
    });
    container.addEventListener('drop', function (e) { if (dragging) e.preventDefault(); });
    container.addEventListener('dragend', function () {
      if (!dragging) return;
      var row = dragging;
      dragging = null;
      row.classList.remove('order-dragging');
      var rows = rowsOf(row.parentNode, selector);
      moved(rows, row, row.parentNode, !same(rows, before));
    });
    // From the keyboard: Alt+↑ / Alt+↓ (or ← / →) moves the row the focus is in.
    container.addEventListener('keydown', function (e) {
      if (!e.altKey) return;
      var row = e.target.closest && e.target.closest(selector);
      if (!row) return;
      var back = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
      var forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
      if (!back && !forward) return;
      var rows = rowsOf(row.parentNode, selector);
      var at = rows.indexOf(row);
      var to = back ? at - 1 : at + 1;
      if (to < 0 || to >= rows.length) return;
      e.preventDefault();
      rows.splice(to, 0, rows.splice(at, 1)[0]);
      moved(rows, row, row.parentNode, true);
    });
  }

  /** Is a row matching `selector` being dragged now? */
  function holds(selector) { return dragging !== null && dragging.isConnected && dragging.matches(selector); }

  return { wire: wire, holds: holds };
})();
