// The topic map: one button per topic, sized by how many memories it holds.
// Hovering or focusing a topic shows its links to related topics; clicking it
// opens its memories. Built with textContent — names come from memory text.

import { layoutTopics } from './topic-layout.js';
import { openInspector } from './inspector.js';

const SVG = 'http://www.w3.org/2000/svg';

let stage = null;
let topics = [];
let edges = [];
let places = new Map();
const buttons = new Map();

export function showTopicMap(atlas) {
  stage = document.getElementById('mb-topics');
  topics = [...atlas.clusters].sort((a, b) => b.count - a.count);
  edges = atlas.edges;
  buttons.clear();
  stage.replaceChildren(document.createElementNS(SVG, 'svg'));
  for (const topic of topics) {
    const button = topicButton(topic, atlas.items);
    buttons.set(topic.id, button);
    stage.append(button);
  }
  // Also fires when the memory list opens beside the map, which narrows it.
  new ResizeObserver(place).observe(stage);
  place();
}

function topicButton(topic, items) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mb-topic';
  button.title = topic.label + ' — ' + topic.count.toLocaleString() + ' memories';
  const name = document.createElement('span');
  name.className = 'mb-topic-name';
  for (const word of topic.label.split(' · ')) {
    const line = document.createElement('span');
    line.textContent = word;
    name.append(line, ' ');
  }
  const count = document.createElement('span');
  count.className = 'mb-topic-count';
  count.textContent = topic.count.toLocaleString();
  button.append(name, count);

  button.addEventListener('click', () => {
    openInspector(topic, items, () => select(null));
    select(topic.id);
  });
  button.addEventListener('pointerenter', () => showLinks(topic.id));
  button.addEventListener('pointerleave', () => showLinks(null));
  button.addEventListener('focus', () => showLinks(topic.id));
  button.addEventListener('blur', () => showLinks(null));
  return button;
}

function select(id) {
  for (const [topicId, button] of buttons) button.classList.toggle('selected', topicId === id);
}

function place() {
  const { clientWidth: width, clientHeight: height } = stage;
  if (!width || !height) return; // the tab is hidden
  places = layoutTopics(topics, width, height);
  for (const topic of topics) {
    const { x, y, r } = places.get(topic.id);
    const button = buttons.get(topic.id);
    button.style.width = button.style.height = 2 * r + 'px';
    button.style.transform = 'translate(' + (x - r) + 'px,' + (y - r) + 'px)';
    // The longest word has to fit across the circle, and three words and the
    // count (about five lines) down it.
    const longest = Math.max(...topic.label.split(' · ').map((w) => w.length));
    button.style.fontSize = Math.max(8, Math.min(15, (r * 1.6) / (longest * 0.62), (r * 1.6) / 5)) + 'px';
  }
  showLinks(null);
}

function showLinks(id) {
  const linked = new Set([id]);
  const lines = [];
  for (const [a, b, weight] of edges) {
    if (id === null || (a !== id && b !== id)) continue;
    linked.add(a).add(b);
    lines.push(linkLine(places.get(a), places.get(b), weight));
  }
  stage.querySelector('svg').replaceChildren(...lines);
  for (const [topicId, button] of buttons) button.classList.toggle('dim', id !== null && !linked.has(topicId));
}

// Drawn from rim to rim, so a link never crosses the names at its ends.
function linkLine(a, b, weight) {
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  const ux = (b.x - a.x) / d;
  const uy = (b.y - a.y) / d;
  const line = document.createElementNS(SVG, 'line');
  line.setAttribute('x1', a.x + ux * a.r);
  line.setAttribute('y1', a.y + uy * a.r);
  line.setAttribute('x2', b.x - ux * b.r);
  line.setAttribute('y2', b.y - uy * b.r);
  line.setAttribute('stroke-width', 1 + 2 * weight);
  return line;
}
