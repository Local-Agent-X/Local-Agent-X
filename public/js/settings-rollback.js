// Settings: Rollback — list recent file captures (src/autonomy/rollback.ts), undo on click.

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function rollbackArtifactSummary(artifacts) {
  const useful = artifacts.filter(a => a.type !== 'none');
  if (useful.length === 0) {
    const reason = (artifacts.find(a => a.type === 'none') || {}).reason || 'no capture';
    return `<span style="color:var(--muted)">${escapeHtml(reason)}</span>`;
  }
  return useful.map(a => {
    if (a.type === 'file-backup') return `${a.sealed ? 'file (sealed copy, kept 24 h)' : 'file'}: ${escapeHtml(a.original)}`;
    if (a.type === 'created') return `new file: ${escapeHtml(a.original)}`;
    if (a.type === 'final') return `deleted for good, no copy kept: ${escapeHtml(a.original)}`;
    return escapeHtml(a.type);
  }).join(', ');
}

async function undoRollback(toolCallId, btn) {
  if (!confirm(`Undo ${toolCallId}? Its files go back to how they were before it; files it created go to the trash.`)) return;
  btn.disabled = true; btn.textContent = '...';
  try {
    const r = await apiFetch('/api/rollback/undo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolCallId })
    });
    const d = await r.json();
    if (r.ok) {
      btn.textContent = 'Undone';
      setTimeout(loadRollbackList, 800);
    } else {
      btn.disabled = false; btn.textContent = 'Undo';
      alert('Undo failed: ' + (d.error || 'unknown'));
    }
  } catch (e) {
    btn.disabled = false; btn.textContent = 'Undo';
    alert('Undo failed: ' + e.message);
  }
}

async function loadRollbackList() {
  const host = document.getElementById('rollback-list');
  if (!host) return;
  host.textContent = 'Loading...';
  try {
    const res = await apiFetch('/api/rollback/list?limit=20');
    if (!res.ok) { host.textContent = 'Could not load rollback list.'; return; }
    const { entries } = await res.json();
    if (!entries || entries.length === 0) {
      host.innerHTML = '<span style="color:var(--muted)">Nothing yet. Every file the agent writes, edits or deletes shows up here, including the files its shell commands name.</span>';
      return;
    }
    host.innerHTML = entries.map((e) => {
      const when = new Date(e.ts).toLocaleString();
      const summary = rollbackArtifactSummary(e.artifacts);
      const button = e.restored
        ? '<span style="color:var(--muted);font-size:.7rem">restored</span>'
        : `<button class="action-btn" style="font-size:.7rem;padding:3px 10px" data-tool-call-id="${escapeHtml(e.toolCallId)}" onclick="undoRollback(this.dataset.toolCallId, this)">Undo</button>`;
      return `<div style="padding:8px 0;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:10px">
        <div style="flex:1;min-width:0">
          <div style="font-family:var(--mono);font-size:.72rem;color:var(--muted)">${escapeHtml(e.toolCallId)} · ${escapeHtml(when)}</div>
          <div><strong>${escapeHtml(e.tool)}</strong></div>
          <div style="font-size:.72rem;color:var(--muted)">${summary}</div>
        </div>
        <div>${button}</div>
      </div>`;
    }).join('');
  } catch (e) {
    host.textContent = 'Could not load rollback list: ' + e.message;
  }
}

// Undo a worker's merge, or redo the undo (src/agency/merge-undo.ts): the
// server names what the step does, or why it cannot run, and one
// confirmation runs it. Shared by this list and the worker's card
// (chat-agent-feeds-actions.js). Returns the step run, or null.
async function runMergeStepUI(agentId) {
  const post = async (body) => {
    const r = await apiFetch('/api/merges/step', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: r.ok, data: await r.json() };
  };
  try {
    const preview = await post({ agentId, preview: true });
    const step = preview.data;
    if (!preview.ok) { alert(step.error || 'No merge of that worker is on record.'); return null; }
    if (step.blocked) { alert('Cannot ' + step.action + ': ' + step.blocked); return null; }
    if (!confirm(step.text)) return null;
    const done = await post({ agentId, action: step.action });
    if (!done.ok || !done.data.ok) { alert(done.data.error || 'Could not ' + step.action + ' the merge.'); return null; }
    return step.action;
  } catch (e) {
    alert('Could not reach the server: ' + e.message);
    return null;
  }
}

// Worker merges: the same step the worker's card offers, kept here because a
// card is gone once dismissed or reloaded.
async function stepMerge(agentId, btn) {
  btn.disabled = true;
  try {
    if (await runMergeStepUI(agentId)) loadMergeList();
  } finally {
    btn.disabled = false;
  }
}

async function loadMergeList() {
  const host = document.getElementById('merge-list');
  if (!host) return;
  try {
    const res = await apiFetch('/api/merges/list');
    if (!res.ok) { host.textContent = 'Could not load worker merges.'; return; }
    const { merges } = await res.json();
    if (!merges || merges.length === 0) {
      host.innerHTML = '<span style="color:var(--muted)">None yet. When a code worker\'s branch is merged, it shows up here.</span>';
      return;
    }
    host.innerHTML = merges.map((m) => {
      const label = m.state === 'merged' ? 'Undo' : 'Redo';
      const files = m.files.length + ' file' + (m.files.length === 1 ? '' : 's');
      return `<div style="padding:8px 0;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:10px">
        <div style="flex:1;min-width:0">
          <div style="font-family:var(--mono);font-size:.72rem;color:var(--muted)">${escapeHtml(m.branch)} → ${escapeHtml(m.baseBranch)} · ${escapeHtml(new Date(m.at).toLocaleString())}</div>
          <div><strong>${escapeHtml(m.label)}</strong></div>
          <div style="font-size:.72rem;color:var(--muted)">${escapeHtml(files)} in ${escapeHtml(m.repoRoot)}${m.state === 'undone' ? ' · undone' : ''}</div>
        </div>
        <div><button class="action-btn" style="font-size:.7rem;padding:3px 10px" data-merge-step="${escapeHtml(m.agentId)}">${label}</button></div>
      </div>`;
    }).join('');
  } catch (e) {
    host.textContent = 'Could not load worker merges: ' + e.message;
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest ? e.target.closest('[data-merge-step]') : null;
  if (btn) stepMerge(btn.getAttribute('data-merge-step'), btn);
});

document.addEventListener('DOMContentLoaded', () => {
  // Lazy-load when the section becomes visible at least once.
  if (document.getElementById('rollback-list')) loadRollbackList();
  if (document.getElementById('merge-list')) loadMergeList();
});
