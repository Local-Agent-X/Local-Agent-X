// Roles for hand-offs: the role templates (Researcher, Coder, Code Reviewer, …)
// a chat or mission hands work to by role (agent_spawn, the Agency planner).
// They are not the user's personal agents: no chat, jobs or connectors of their
// own. The hub shows them in a collapsed shelf: your own roles (made here, by a
// chat, or saved from an agent) apart from the ones built into LAX; a click
// opens one in the side panel to edit, and yours to delete. New agent starts
// from any of them. GET /api/agents/templates lists only these.

import { esc } from './helpers.js';
import { idSegment, UNUSABLE_ID } from './id-segment.js';
import { openAgentForm, closeAgentDetail } from './panel.js';

export async function loadAgentTemplates() {
  const list = document.getElementById('agents-templates-list');
  const count = document.getElementById('agents-templates-count');
  if (!list) return;
  try {
    const r = await fetch(`${API}/api/agents/templates`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    const templates = await r.json();
    if (count) count.textContent = Array.isArray(templates) ? `(${templates.length})` : '';
    if (!Array.isArray(templates) || templates.length === 0) {
      list.innerHTML = '<div class="hub-empty">No roles yet.</div>';
      return;
    }
    const chip = (t) => `
      <button type="button" class="hub-role" data-role-id="${esc(t.id)}" onclick="showTemplateDetail(this.dataset.roleId)" title="${esc(t.description || '')}">
        <span class="hub-role-icon">${t.icon ? esc(t.icon) : '&#129302;'}</span>
        <span class="hub-role-name">${esc(t.name)}</span>
      </button>`;
    const yours = templates.filter((t) => !t.builtIn);
    const builtIn = templates.filter((t) => t.builtIn);
    list.innerHTML = '<div class="hub-roles-head">Your roles</div>'
      + (yours.length ? `<div class="hub-roles">${yours.map(chip).join('')}</div>` : '<div class="hub-empty">None yet. + New role, Save as a role on an agent\u2019s page, or ask a chat to make one.</div>')
      + `<div class="hub-roles-head">Built into LAX</div><div class="hub-roles">${builtIn.map(chip).join('')}</div>`;
  } catch { list.innerHTML = '<div class="hub-empty">Failed to load</div>'; }
}

export function showTemplateForm(existing) {
  openAgentForm();
  const form = document.getElementById('agents-template-form');
  const t = existing || { id: '', name: '', role: '', systemPrompt: '', description: '', allowedTools: [] };
  const isEdit = !!t.id;
  form.innerHTML = `
    <h2 style="font-family:var(--mono);font-size:1rem;color:var(--accent);margin-bottom:6px">${isEdit ? 'Edit' : 'New'} role</h2>
    <p class="hub-note">${t.builtIn ? 'Built into LAX: a change here applies on this computer. ' : ''}Used when a chat or mission hands work to this role, and New agent can start from it.</p>
    <div class="field"><label class="field-label">Name</label><input class="field-input" id="tpl-name" value="${esc(t.name)}" placeholder="e.g. Code Reviewer"></div>
    <div class="field"><label class="field-label">Role</label><input class="field-input" id="tpl-role" value="${esc(t.role)}" placeholder="e.g. reviewer, coder, researcher"></div>
    <div class="field"><label class="field-label">Description</label><input class="field-input" id="tpl-desc" value="${esc(t.description)}" placeholder="What this role does"></div>
    <div class="field"><label class="field-label">System Prompt</label><textarea class="field-input" id="tpl-prompt" rows="6" style="resize:vertical" placeholder="You are a...">${esc(t.systemPrompt)}</textarea></div>
    <div class="field"><label class="field-label">Allowed Tools (comma-separated, leave empty for all)</label><input class="field-input" id="tpl-tools" value="${esc((t.allowedTools || []).join(', '))}" placeholder="read, write, bash, web_fetch"></div>
    <div style="display:flex;gap:8px;margin-top:16px">
      <button class="action-btn primary" data-role-id="${esc(t.id)}" onclick="saveTemplate(this.dataset.roleId)">${isEdit ? 'Update' : 'Create'}</button>
      <button class="action-btn secondary" onclick="cancelTemplateForm()">Cancel</button>
      ${isEdit && !t.builtIn ? `<button class="action-btn danger" data-role-id="${esc(t.id)}" onclick="deleteTemplate(this.dataset.roleId)">Delete</button>` : ''}
    </div>
  `;
}

export async function saveTemplate(existingId) {
  const segment = idSegment(existingId);
  if (existingId && !segment) { alert(UNUSABLE_ID); return; }
  const name = document.getElementById('tpl-name')?.value.trim();
  const role = document.getElementById('tpl-role')?.value.trim();
  const desc = document.getElementById('tpl-desc')?.value.trim();
  const prompt = document.getElementById('tpl-prompt')?.value.trim();
  const toolsStr = document.getElementById('tpl-tools')?.value.trim();
  const tools = toolsStr ? toolsStr.split(',').map(s => s.trim()).filter(Boolean) : [];
  if (!name || !role) { alert('Name and role are required'); return; }
  const body = { name, role, description: desc, systemPrompt: prompt, allowedTools: tools };
  try {
    await fetch(existingId ? `${API}/api/agents/templates/${segment}` : `${API}/api/agents/templates`, {
      method: existingId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify(body)
    });
    loadAgentTemplates();
    cancelTemplateForm();
  } catch {}
}

export async function showTemplateDetail(id) {
  try {
    const r = await fetch(`${API}/api/agents/templates`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    const templates = await r.json();
    const t = templates.find(tpl => tpl.id === id);
    if (t) showTemplateForm(t);
  } catch {}
}

export async function deleteTemplate(id) {
  const segment = idSegment(id);
  if (!segment) { alert(UNUSABLE_ID); return; }
  if (!confirm('Delete this role?')) return;
  try {
    await fetch(`${API}/api/agents/templates/${segment}`, { method: 'DELETE', headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    loadAgentTemplates();
    cancelTemplateForm();
  } catch {}
}

export function cancelTemplateForm() {
  closeAgentDetail();
}

window.loadAgentTemplates = loadAgentTemplates;
window.showTemplateForm = showTemplateForm;
window.saveTemplate = saveTemplate;
window.showTemplateDetail = showTemplateDetail;
window.deleteTemplate = deleteTemplate;
window.cancelTemplateForm = cancelTemplateForm;
