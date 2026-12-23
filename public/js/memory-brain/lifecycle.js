// Loads the memory map the first time the Memory settings tab is opened, and
// re-reads the agent's card on every open.

import { loadAtlas } from './data.js';
import { showTopicMap } from './topic-map.js';
import { ensureCoreNode } from './core-node.js';

let loaded = false;

export async function ensure() {
  if (!document.getElementById('mem-brain')) return;
  ensureCoreNode(); // re-read identity/facts so the dossier reflects mid-session edits
  if (loaded) return;
  loaded = true;

  const status = document.getElementById('mb-loading');
  status.textContent = 'Organizing memories…';
  status.style.display = '';
  try {
    const atlas = await loadAtlas();
    status.style.display = 'none';
    await show(atlas);
  } catch {
    loaded = false; // the next open tries again
    status.textContent = 'Could not load the memory map';
  }
}

async function show(atlas) {
  const hasTopics = atlas.clusters.length > 0;
  document.getElementById('mb-empty').style.display = hasTopics ? 'none' : '';
  document.getElementById('mb-hint').style.display = hasTopics ? '' : 'none';
  if (!hasTopics) return;
  const total = document.createElement('b');
  total.textContent = atlas.total.toLocaleString();
  document.getElementById('mb-hud').replaceChildren(total, ' memories in ' + atlas.clusters.length + ' topics');
  await showTopicMap(atlas);
}
