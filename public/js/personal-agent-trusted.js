// ── The sites a personal agent works on without asking ──
//
// After a chat reads something from outside, saving to memory or to the
// agent's notes asks first: a page could slip in text dressed up as a note.
// An agent that works on one site every day (Invo in Thrive) would ask on
// every save. The user lists such sites here, for this agent only
// (PATCH trustedSites, src/agents/personal-trusted-sites.ts). It saves without
// asking only when everything its chat read is on this list.
//
// paint(box, agent) draws the field; read(box) gives the list to save. What
// trust in a site settles is said in the server's words (ask-texts.js).
window.laxAgentTrusted = (function () {
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function paint(box, agent) {
    box.appendChild(window.laxAskTexts.put(el('div', 'collab-card-note'), function (texts) { return texts.agent.trusted; }));
    var area = el('textarea', 'agent-card-input agent-trusted-sites');
    area.rows = 3;
    area.placeholder = 'One site per line, e.g. thrivemetrics.com';
    area.value = (agent.trustedSites || []).join('\n');
    box.appendChild(area);
  }

  function read(box) {
    var area = box.querySelector('.agent-trusted-sites');
    if (!area) return undefined;
    return area.value.split(/[\n,]/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  return { paint: paint, read: read };
})();
