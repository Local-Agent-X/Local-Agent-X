// Where each topic sits inside the brain. A topic is a ball whose volume is in
// proportion to its memories. Similar topics start near each other (the server's
// cx/cy/cz); the balls are then pushed apart until none overlap and all fit the
// space inside the shell (INNER, which brain-shape.js draws around).

export const INNER = { center: [0, 0.05, 0], radii: [1.1, 0.62, 0.78] };

const FILL = 0.3; // share of the inner space the balls take up
const GAP = 0.03;
const MIN_RADIUS = 0.08;
const STEPS = 300;

// topics: [{ id, count, cx, cy, cz }] → Map of id → { p: [x, y, z], r }.
export function layoutTopics(topics) {
  const total = topics.reduce((sum, t) => sum + t.count, 0) || 1;
  const perMemory = (FILL * INNER.radii[0] * INNER.radii[1] * INNER.radii[2]) / total;
  const homes = [axis(topics, 'cx', 0), axis(topics, 'cy', 1), axis(topics, 'cz', 2)];
  const seeds = topics.map((t, i) => ({
    id: t.id,
    home: homes.map((h) => h[i]),
    r: Math.max(MIN_RADIUS, Math.cbrt(t.count * perMemory)),
  }));

  for (let scale = 1; ; scale *= 0.94) {
    const nodes = seeds.map((s) => ({ ...s, p: [...s.home], r: s.r * scale }));
    settle(nodes);
    if (scale < 0.2 || fits(nodes)) return new Map(nodes.map((n) => [n.id, { p: n.p, r: n.r }]));
  }
}

// One coordinate of every topic. Topics are spaced by their order along the axis,
// not by its values: one unusual topic would squeeze the rest into a corner.
function axis(topics, key, dim) {
  const order = topics.map((_, i) => i).sort((a, b) => topics[a][key] - topics[b][key]);
  const coordinate = [];
  order.forEach((topic, rank) => {
    const along = topics.length > 1 ? (2 * rank) / (topics.length - 1) - 1 : 0;
    // The offset keeps topics that tie on every axis off one straight line.
    coordinate[topic] = INNER.center[dim] + INNER.radii[dim] * (0.85 * along + 0.02 * ((topic * (dim + 2)) % 7));
  });
  return coordinate;
}

function settle(nodes) {
  for (let step = 0; step < STEPS; step++) {
    // The pull home fades out, so the last steps only separate.
    const pull = 0.06 * Math.max(0, 1 - step / (STEPS * 0.6));
    for (const n of nodes) for (let k = 0; k < 3; k++) n.p[k] += (n.home[k] - n.p[k]) * pull;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) separate(nodes[i], nodes[j]);
    }
    for (const n of nodes) keepInside(n);
  }
}

function separate(a, b) {
  const d = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]) || 0.001;
  const push = (a.r + b.r + GAP - d) / 2;
  if (push <= 0) return;
  for (let k = 0; k < 3; k++) {
    const u = (b.p[k] - a.p[k]) / d;
    a.p[k] -= u * push;
    b.p[k] += u * push;
  }
}

function keepInside(n) {
  const room = INNER.radii.map((r) => Math.max(0.01, r - n.r));
  const out = Math.hypot(...n.p.map((v, k) => (v - INNER.center[k]) / room[k]));
  if (out > 1) n.p = n.p.map((v, k) => INNER.center[k] + (v - INNER.center[k]) / out);
}

function fits(nodes) {
  return nodes.every((a, i) => nodes.slice(i + 1).every((b) =>
    Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1], a.p[2] - b.p[2]) >= a.r + b.r));
}
