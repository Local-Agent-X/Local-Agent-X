// An issue, in the side panel: a ticket agents file through the issue_* tools
// and agent_escalate (src/agents/escalation-core.ts). The hub has no issue list;
// an escalation in the inbox opens its issue here, to read, comment, change
// status or delete.

import { esc, timeAgo } from './helpers.js';
import { idSegment, UNUSABLE_ID } from './id-segment.js';
import { openAgentPanel, closeAgentDetail } from './panel.js';

export async function showIssueDetail(id) {
  openAgentPanel();
  const detail = document.getElementById('agents-detail-view');
  try {
    const segment = idSegment(id);
    if (!segment) throw new Error(UNUSABLE_ID);
    const r = await fetch(`${API}/api/issues/${segment}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    const i = await r.json();
    if (!detail) return;
    const statusColor = { open: 'var(--accent)', 'in-progress': 'var(--warn)', blocked: 'var(--danger)', done: '#4caf50', cancelled: 'var(--muted)' }[i.status] || 'var(--muted)';
    detail.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <h2 style="font-family:var(--mono);font-size:.9rem;color:var(--accent)">${esc(i.id)}: ${esc(i.title)}</h2>
        <span style="font-size:.7rem;font-family:var(--mono);color:${statusColor};border:1px solid ${statusColor};padding:2px 10px;border-radius:10px">${esc(i.status.toUpperCase())}</span>
      </div>
      <div class="agent-detail-grid">
        <div class="agent-detail-field"><span class="agent-detail-label">Assignee</span><span>${esc(i.assignee || 'Unassigned')}</span></div>
        <div class="agent-detail-field"><span class="agent-detail-label">Priority</span><span>${esc(i.priority)}</span></div>
        <div class="agent-detail-field"><span class="agent-detail-label">Created By</span><span>${esc(i.createdBy)}</span></div>
        <div class="agent-detail-field"><span class="agent-detail-label">Created</span><span>${new Date(i.createdAt).toLocaleString()}</span></div>
      </div>
      <div style="margin-top:12px">
        <div class="agent-detail-label">Description</div>
        <div style="background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:12px;font-size:.8rem;line-height:1.5;margin-top:4px">${esc(i.description || 'No description')}</div>
      </div>
      <div style="margin-top:12px">
        <div class="agent-detail-label">Status</div>
        <select class="field-input" style="font-size:.75rem;padding:4px 8px;margin-top:4px" data-issue-id="${esc(i.id)}" onchange="updateIssueStatus(this.dataset.issueId,this.value)">
          <option value="open" ${i.status==='open'?'selected':''}>Open</option>
          <option value="in-progress" ${i.status==='in-progress'?'selected':''}>In Progress</option>
          <option value="blocked" ${i.status==='blocked'?'selected':''}>Blocked</option>
          <option value="done" ${i.status==='done'?'selected':''}>Done</option>
          <option value="cancelled" ${i.status==='cancelled'?'selected':''}>Cancelled</option>
        </select>
      </div>
      ${i.comments && i.comments.length > 0 ? `
        <div style="margin-top:12px">
          <div class="agent-detail-label">Comments (${i.comments.length})</div>
          ${i.comments.map(c => `
            <div style="background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:8px 12px;margin-top:6px;font-size:.78rem">
              <div style="display:flex;justify-content:space-between;margin-bottom:4px">
                <span style="font-family:var(--mono);color:var(--accent);font-size:.68rem">${esc(c.author)}</span>
                <span style="color:var(--muted);font-size:.65rem">${timeAgo(c.createdAt)}</span>
              </div>
              <div style="line-height:1.4">${esc(c.content)}</div>
            </div>
          `).join('')}
        </div>
      ` : ''}
      <div style="margin-top:12px;display:flex;gap:6px">
        <input id="issue-comment-input" class="field-input" style="flex:1;font-size:.75rem;padding:6px 10px" placeholder="Add a comment...">
        <button class="action-btn primary" style="font-size:.7rem" data-issue-id="${esc(i.id)}" onclick="addIssueComment(this.dataset.issueId)">Comment</button>
      </div>
      <div style="margin-top:12px">
        <button class="action-btn danger" style="font-size:.7rem" data-issue-id="${esc(i.id)}" onclick="deleteIssue(this.dataset.issueId)">Delete Issue</button>
      </div>
    `;
  } catch { if (detail) detail.innerHTML = '<p style="color:var(--muted)">Failed to load issue</p>'; }
}

export async function updateIssueStatus(id, status) {
  const segment = idSegment(id);
  if (!segment) { alert(UNUSABLE_ID); return; }
  try {
    await fetch(`${API}/api/issues/${segment}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ status })
    });
    showIssueDetail(id);
  } catch {}
}

export async function addIssueComment(id) {
  const input = document.getElementById('issue-comment-input');
  if (!input || !input.value.trim()) return;
  const segment = idSegment(id);
  if (!segment) { alert(UNUSABLE_ID); return; }
  try {
    await fetch(`${API}/api/issues/${segment}/comments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ content: input.value.trim(), author: 'user' })
    });
    input.value = '';
    showIssueDetail(id);
  } catch {}
}

export async function deleteIssue(id) {
  const segment = idSegment(id);
  if (!segment) { alert(UNUSABLE_ID); return; }
  if (!confirm('Delete this issue?')) return;
  try {
    await fetch(`${API}/api/issues/${segment}`, { method: 'DELETE', headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    closeAgentDetail();
  } catch {}
}

window.showIssueDetail = showIssueDetail;
window.updateIssueStatus = updateIssueStatus;
window.addIssueComment = addIssueComment;
window.deleteIssue = deleteIssue;
