// Where each topic's bubble goes. Area is proportional to the number of memories,
// and similar topics start near each other (the server's cx/cy); the bubbles are
// then pushed apart until none overlap and all fit the panel.

const FILL = 0.52; // share of the panel the bubbles cover
const GAP = 8;
const MIN_RADIUS = 26;
const STEPS = 400;

// topics: [{ id, count, cx, cy }] → Map of id → { x, y, r }, in pixels.
export function layoutTopics(topics, width, height) {
  const total = topics.reduce((sum, t) => sum + t.count, 0) || 1;
  const perMemory = (FILL * width * height) / (Math.PI * total);
  const spread = (key, size) => {
    const values = topics.map((t) => t[key]);
    const min = Math.min(...values);
    const range = Math.max(...values) - min || 1;
    return (v) => size * (0.1 + (0.8 * (v - min)) / range);
  };
  const toX = spread('cx', width);
  const toY = spread('cy', height);
  const seeds = topics.map((t, i) => ({
    id: t.id,
    // The offset keeps two topics at one position from having no way apart.
    homeX: toX(t.cx) + (i % 5),
    homeY: toY(t.cy) + (i % 7),
    r: Math.max(MIN_RADIUS, Math.sqrt(t.count * perMemory)),
  }));

  for (let scale = 1; ; scale *= 0.94) {
    const nodes = seeds.map((s) => ({ ...s, x: s.homeX, y: s.homeY, r: s.r * scale }));
    settle(nodes, width, height);
    if (scale < 0.2 || fits(nodes, width, height)) return new Map(nodes.map((n) => [n.id, { x: n.x, y: n.y, r: n.r }]));
  }
}

function settle(nodes, width, height) {
  for (let step = 0; step < STEPS; step++) {
    // The pull home fades out, so the last steps only separate.
    const pull = 0.06 * Math.max(0, 1 - step / (STEPS * 0.6));
    for (const n of nodes) {
      n.x += (n.homeX - n.x) * pull;
      n.y += (n.homeY - n.y) * pull;
    }
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) separate(nodes[i], nodes[j]);
    }
    for (const n of nodes) {
      n.x = Math.min(width - n.r - GAP, Math.max(n.r + GAP, n.x));
      n.y = Math.min(height - n.r - GAP, Math.max(n.r + GAP, n.y));
    }
  }
}

function separate(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy) || 0.01;
  const push = (a.r + b.r + GAP - d) / 2;
  if (push <= 0) return;
  a.x -= (dx / d) * push;
  a.y -= (dy / d) * push;
  b.x += (dx / d) * push;
  b.y += (dy / d) * push;
}

function fits(nodes, width, height) {
  return nodes.every((a, i) => 2 * (a.r + GAP) <= Math.min(width, height)
    && nodes.slice(i + 1).every((b) => Math.hypot(a.x - b.x, a.y - b.y) > a.r + b.r));
}
