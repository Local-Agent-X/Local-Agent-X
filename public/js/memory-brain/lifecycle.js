// Shows memory as it is now each time the Memory settings tab is opened: re-reads
// the agent's card and the memory map. The map on screen is drawn again only when
// its memories changed, so an unchanged one keeps the user's view and open topic.

import { loadAtlas } from './data.js';
import { showTopicMap } from './topic-map.js';
import { ensureCoreNode } from './core-node.js';
import { closeInspector } from './inspector.js';

let opens = 0; // only the newest open's answer is shown
let drawn = null; // the atlas on screen, with or without topics
let watching = false;

export async function ensure() {
  if (!document.getElementById('mem-brain')) return;
  watchSettingsReopen();
  ensureCoreNode(); // re-read identity/facts so the dossier reflects mid-session edits

  const open = ++opens;
  // A map already on screen stays usable while the server answers.
  if (!drawn?.clusters.length) showStatus('Organizing memories…');
  let atlas = null;
  try {
    atlas = await loadAtlas();
    // The server answers this way when it could not work out the topics.
    if (atlas.total > 0 && !atlas.clusters.length) throw new Error('Memories without topics');
    if (open === opens) await show(atlas);
  } catch {
    if (atlas && drawn === atlas) drawn = null; // half drawn: the next open draws it again
    if (open !== opens) return;
    if (drawn?.clusters.length) showTotals(drawn, ' · could not refresh');
    else showStatus('Could not load the memory map');
  }
}

// Settings reopened on the Memory tab selects no tab, so nothing calls ensure().
function watchSettingsReopen() {
  const settings = document.getElementById('settings-modal-overlay');
  if (watching || !settings) return;
  watching = true;
  let visible = settings.classList.contains('visible');
  new MutationObserver(() => {
    const was = visible;
    visible = settings.classList.contains('visible');
    if (visible && !was && document.getElementById('stab-memory')?.classList.contains('active')) ensure();
  }).observe(settings, { attributes: true, attributeFilter: ['class'] });
}

function showStatus(text) {
  const status = document.getElementById('mb-loading');
  status.textContent = text;
  status.style.display = '';
  document.getElementById('mb-empty').style.display = 'none';
}

async function show(atlas) {
  const hasTopics = atlas.clusters.length > 0;
  document.getElementById('mb-loading').style.display = 'none';
  document.getElementById('mb-empty').style.display = hasTopics ? 'none' : '';
  document.getElementById('mb-hint').style.display = hasTopics ? '' : 'none';
  showTotals(atlas);
  if (drawn && JSON.stringify(drawn) === JSON.stringify(atlas)) return;
  removeMap();
  drawn = atlas;
  if (hasTopics) await showTopicMap(atlas);
}

function showTotals(atlas, note = '') {
  const hud = document.getElementById('mb-hud');
  hud.replaceChildren();
  if (!atlas.clusters.length) return;
  const total = document.createElement('b');
  total.textContent = atlas.total.toLocaleString();
  hud.append(total, ' memories in ' + atlas.clusters.length + ' topics' + note);
}

// The map's listeners and observers sit on its stage, so a fresh stage drops them
// all; the frame loop stops when the old stage leaves the page.
function removeMap() {
  const stage = document.getElementById('mb-topics');
  if (!stage.hasChildNodes()) return;
  if (stage.querySelector('.mb-topic.selected')) closeInspector(); // it lists the old topic
  // Browsers allow few live WebGL contexts; do not wait for garbage collection.
  stage.querySelector('canvas')?.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
  stage.replaceWith(stage.cloneNode(false));
}
