// The macOS permission sheet and its drag panel (public/mac-permissions.html),
// two desktop windows opened by desktop/src/mac-permission-sheet.ts. Every
// grant is read and asked for in the desktop (window.desktop.macPermissions);
// this page only shows the cards and passes on the presses.
import { PERMISSIONS, cardView, dragLine, footerView } from './mac-permissions/cards.js';

const bridge = window.desktop && window.desktop.macPermissions;
const params = new URLSearchParams(location.search);
const asked = new Set();
let latest = null;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderSheet(state) {
  const list = document.getElementById('cards');
  list.replaceChildren(...PERMISSIONS.map((p) => {
    const view = cardView(p.kind, state, asked.has(p.kind));
    const card = el('div', 'card' + (view.done ? ' done' : ''));
    card.append(el('div', 'icon', p.icon));
    const text = el('div', 'text');
    text.append(el('div', 'title', p.title), el('div', 'why', p.why));
    if (view.note) text.append(el('div', 'note', view.note));
    card.append(text);
    const button = el('button', view.done ? 'state' : 'allow', view.done ? 'Done ✓' : view.button);
    button.disabled = view.done;
    button.addEventListener('click', () => {
      asked.add(p.kind);
      renderSheet(latest);
      void bridge.allow(p.kind);
    });
    card.append(button);
    return card;
  }));
  const footer = footerView(state);
  const next = document.getElementById('next');
  next.textContent = footer.label;
  next.disabled = footer.action === 'none';
  next.dataset.action = footer.action;
}

function renderDrag(state) {
  const name = (state && state.appName) || 'Agent X';
  document.getElementById('drag-line').textContent = dragLine(params.get('kind'), name);
  document.getElementById('tile-name').textContent = name;
}

function render(state) {
  latest = state;
  if (params.get('view') === 'drag') renderDrag(state);
  else renderSheet(state);
}

async function start() {
  if (!bridge) return;
  document.body.dataset.view = params.get('view') === 'drag' ? 'drag' : 'sheet';
  bridge.onState(render);
  if (document.body.dataset.view === 'drag') {
    const icon = await bridge.icon();
    if (icon) document.getElementById('tile-icon').src = icon;
    // A drag out of the page is the desktop's to start: the file is the app.
    document.getElementById('tile').addEventListener('mousedown', (e) => { e.preventDefault(); bridge.drag(); });
  } else {
    document.getElementById('next').addEventListener('click', (e) => {
      if (e.currentTarget.dataset.action === 'continue') bridge.continue();
      else if (e.currentTarget.dataset.action === 'reopen') bridge.reopen();
    });
    document.getElementById('later').addEventListener('click', () => window.close());
  }
  render(await bridge.state());
}

void start();
