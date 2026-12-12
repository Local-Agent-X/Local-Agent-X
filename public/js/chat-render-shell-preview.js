// ── Chat: Rendering — the command on a shell approval card ──
//
// A shell ask carries its whole command and the folder it runs in as a typed
// preview ({ kind: 'shell', cmd, cwd, explanation }, src/types/server-events.ts,
// built by src/tool-execution/approval-card-text.ts). The card's line used to
// be the command cut at 150 characters: on a long command the `rm -rf` the
// card warned about sat past the cut, and the user was asked to approve text
// they could not read (2026-10-31). This block shows the command in full, no
// scroll box and no cut, under the card's line (which says why it is asking).
//
// The command was written by the model, so it is set with textContent, never
// parsed as HTML. The explanation is already the card's line; it is not
// repeated here.
//
// External deps: none. Called by renderApproval (chat-render-approvals.js).

function makeShellPreviewBlock(preview) {
  const box = document.createElement('div');
  box.className = 'shell-preview';
  const cmd = document.createElement('pre');
  cmd.className = 'shell-preview-command';
  cmd.textContent = String(preview.cmd || '');
  box.appendChild(cmd);
  if (preview.cwd) {
    const cwd = document.createElement('div');
    cwd.className = 'shell-preview-cwd';
    cwd.textContent = 'Runs in ' + String(preview.cwd);
    box.appendChild(cwd);
  }
  return box;
}

// Put the command under the card's line, above the buttons.
function applyShellPreview(card, preview) {
  if (!card || !preview || preview.kind !== 'shell') return;
  const block = makeShellPreviewBlock(preview);
  const line = card.querySelector('.approval-context');
  if (line && line.parentNode) line.parentNode.insertBefore(block, line.nextSibling);
  else card.insertBefore(block, card.querySelector('.approval-actions'));
}

// The other typed previews an ask carries (ActionPreview, server-events.ts):
// a file write as its diff, a request as its method, address and body, a
// payment as its amount and recipient. They were sent and nothing drew them:
// the card showed its one line and the raw arguments folded away (2026-12-11).
// Model-written text again, so every part is set with textContent.
function makeActionPreviewBlock(preview) {
  const box = document.createElement('div');
  box.className = 'shell-preview action-preview action-preview-' + preview.kind;
  const line = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; box.appendChild(d); return d; };
  if (preview.kind === 'file') {
    const n = preview.lineCount || {};
    line('shell-preview-cwd', String(preview.path || '') + '  +' + (n.added || 0) + ' \u2212' + (n.removed || 0));
    if (preview.diff) {
      const pre = document.createElement('pre');
      pre.className = 'shell-preview-command action-preview-diff';
      String(preview.diff).split('\n').forEach((t) => {
        const s = document.createElement('span');
        s.className = t.startsWith('+') && !t.startsWith('+++') ? 'add' : t.startsWith('-') && !t.startsWith('---') ? 'del' : 'ctx';
        s.textContent = t;
        pre.appendChild(s);
      });
      box.appendChild(pre);
    }
    if (preview.truncated) line('shell-preview-cwd', 'The rest of the change is not shown.');
  } else if (preview.kind === 'network') {
    const pre = document.createElement('pre');
    pre.className = 'shell-preview-command';
    pre.textContent = String(preview.method || 'GET') + ' ' + String(preview.url || '');
    box.appendChild(pre);
    if (preview.bodyPreview) {
      const body = document.createElement('pre');
      body.className = 'shell-preview-command';
      body.textContent = String(preview.bodyPreview) + (preview.bodyTruncated ? '\n\u2026' : '');
      box.appendChild(body);
    }
  } else if (preview.kind === 'money') {
    line('action-preview-amount', String(preview.formatted || ''));
    line('shell-preview-cwd', 'To ' + String(preview.recipient || '?') + (preview.source ? ' \u00b7 from ' + String(preview.source) : ''));
  } else {
    return null;
  }
  return box;
}

// Every typed preview on an ask, under the card's line. Shell asks keep their own block above.
function applyActionPreview(card, preview) {
  if (!card || !preview) return;
  if (preview.kind === 'shell') { applyShellPreview(card, preview); return; }
  const block = makeActionPreviewBlock(preview);
  if (!block) return;
  const line = card.querySelector('.approval-context');
  if (line && line.parentNode) line.parentNode.insertBefore(block, line.nextSibling);
  else card.insertBefore(block, card.querySelector('.approval-actions'));
}
