// The topic map: a brain that turns slowly, with every topic glowing inside it.
// Hovering or focusing a topic lights its links; opening one flies to it and lists
// its memories. The scene draws the picture; this file owns what is hovered, what
// is open, and the frame loop, which stops while the map is off screen.

import { layoutTopics } from './topic-layout.js';
import { createView } from './view.js';
import { createNames } from './topic-names.js';
import { openInspector, closeInspector } from './inspector.js';

const CLICK_SLOP = 5; // pixels a press may wander and still be a click

export async function showTopicMap(atlas) {
  const stage = document.getElementById('mb-topics');
  const topics = [...atlas.clusters].sort((a, b) => b.count - a.count);
  const places = layoutTopics(topics);
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const canvas = document.createElement('canvas');
  stage.replaceChildren(canvas);

  const view = createView();
  let hovered = null;
  let selected = null;
  let dragging = false;
  let linked = new Set();
  const active = () => hovered ?? selected;

  function relight() {
    const id = active();
    linked = new Set(atlas.edges.filter(([a, b]) => a === id || b === id).flatMap(([a, b]) => [a, b]));
    names.mark(selected, id, linked);
  }
  function hover(id) {
    if (dragging || hovered === id) return;
    hovered = id;
    relight();
  }
  function open(id) {
    openInspector(topics.find((t) => t.id === id), atlas.items, () => {
      selected = null;
      view.flyHome();
      relight();
    });
    selected = id;
    view.flyTo(places.get(id));
    relight();
  }
  const names = createNames(stage, topics, { open, hover });

  const spots = () => new Map(topics.map((t) => [t.id, view.project(places.get(t.id).p)]));
  function topicAt(x, y) {
    const at = spots();
    const hit = topics
      .filter((t) => Math.hypot(at.get(t.id).x - x, at.get(t.id).y - y) < places.get(t.id).r * at.get(t.id).scale)
      .sort((a, b) => at.get(a.id).depth - at.get(b.id).depth)[0];
    return hit ? hit.id : null;
  }
  listen(canvas, view, {
    hover,
    topicAt,
    drag: (on) => { dragging = on; },
    click: (id) => { if (id !== null) open(id); else if (selected !== null) closeInspector(); },
  });

  const scene = await loadScene(canvas, { topics, items: atlas.items, edges: atlas.edges, places, still });
  runWhileVisible(stage, {
    size(width, height) {
      view.resize(width, height);
      scene?.resize(width, height);
      names.measure();
    },
    shown: () => scene?.tint(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#40f0f0'),
    frame(seconds) {
      view.step(seconds, !still && !dragging && active() === null);
      names.place(spots(), active());
      scene?.draw(seconds, view, active(), linked);
    },
  });
}

// Without WebGL (a blocked GPU, a bare browser) the names still turn, light up
// and open; only the picture behind them is missing.
async function loadScene(canvas, options) {
  try {
    const { createScene } = await import('./scene.js');
    return createScene(canvas, options);
  } catch (e) {
    console.warn('[memory-brain] no 3D picture, names only:', e.message);
    return null;
  }
}

function listen(canvas, view, on) {
  let press = null;
  canvas.addEventListener('pointerdown', (e) => {
    press = { x: e.clientX, y: e.clientY, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!press) { on.hover(on.topicAt(e.offsetX, e.offsetY)); return; }
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (!press.moved && Math.hypot(dx, dy) < CLICK_SLOP) return;
    press = { x: e.clientX, y: e.clientY, moved: true };
    on.drag(true);
    view.turn(dx, dy);
  });
  canvas.addEventListener('pointerup', (e) => {
    const clicked = press && !press.moved;
    press = null;
    on.drag(false);
    if (clicked) on.click(on.topicAt(e.offsetX, e.offsetY));
  });
  canvas.addEventListener('pointercancel', () => { press = null; on.drag(false); });
  canvas.addEventListener('pointerleave', () => { if (!press) on.hover(null); });
  // A plain wheel scrolls the page; a pinch or Ctrl+wheel zooms the brain.
  canvas.parentElement.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    view.zoomBy(Math.exp(e.deltaY * 0.004));
  }, { passive: false });
}

function runWhileVisible(stage, { size, shown, frame }) {
  let raf = 0;
  let last = 0;
  const resize = () => {
    if (stage.clientWidth && stage.clientHeight) size(stage.clientWidth, stage.clientHeight);
  };
  const tick = (now) => {
    raf = requestAnimationFrame(tick);
    frame(Math.min(0.1, (now - last) / 1000)); // a stalled tab must not jump
    last = now;
  };
  // Also fires when the memory list opens beside the map, which narrows it.
  new ResizeObserver(resize).observe(stage);
  new IntersectionObserver(([entry]) => {
    cancelAnimationFrame(raf);
    if (!entry.isIntersecting) return;
    resize();
    shown();
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }).observe(stage);
}
