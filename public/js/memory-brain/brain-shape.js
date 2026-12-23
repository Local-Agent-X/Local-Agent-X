// The surface of the brain, as numbers: two hemispheres with folds, a cerebellum
// and a stem. The front points to +x, up is +y. Pure, so it needs no renderer.

const TAU = Math.PI * 2;

// Each part: { positions, folds (0 in a groove … 1 on a ridge), index }.
export function brainParts() {
  return [
    part(420, 280, cortex),
    part(120, 90, cerebellum),
    part(40, 40, stem),
  ];
}

// A point on the cortex in the given unit direction, and how high its fold is.
export function cortex([dx, dy, dz]) {
  let x = dx * 1.45;
  let y = dy * (dy > 0 ? 0.98 : 0.74);
  let z = dz * 1.04;
  // The temporal lobe hangs below the front half of each side.
  const lobe = Math.exp(-((x - 0.3) ** 2) / 0.3 - ((dy + 0.5) ** 2) / 0.1) * smooth(0.15, 0.6, Math.abs(dz));
  y -= 0.2 * lobe;
  z *= 1 + 0.08 * lobe;
  // The split between the hemispheres, deepest on top.
  const split = Math.exp(-((z / 0.075) ** 2)) * smooth(-0.35, 0.35, dy);
  const fold = foldHeight(x, y, z);
  const k = 1 - 0.17 * split - 0.075 * (1 - fold);
  return { p: [x * k, y * k, z * k], fold: fold * (1 - split) };
}

function cerebellum([dx, dy, dz]) {
  const ridge = 1 - Math.exp(-3 * Math.sin(dy * 17 + dx * 2) ** 2);
  const k = 0.94 + 0.06 * ridge;
  return { p: [-0.98 + dx * 0.4 * k, -0.66 + dy * 0.27 * k, dz * 0.62 * k], fold: ridge };
}

function stem([dx, dy, dz]) {
  const y = -0.8 + dy * 0.34;
  return { p: [-0.5 + (y + 0.8) * 0.35 + dx * 0.15, y, dz * 0.15], fold: 0.8 };
}

// Contour lines of a smooth noise wander and fork the way folds do.
function foldHeight(x, y, z) {
  const wx = noise(x * 2.1 + 9, y * 2.1, z * 2.1);
  const wy = noise(x * 2.1, y * 2.1 + 17, z * 2.1);
  const n = noise(x * 2.3 + wx * 1.3, y * 2.3 + wy * 1.3, z * 2.3 + wx);
  return 1 - Math.exp(-5 * Math.sin(n * 15) ** 2); // rounded on both sides, so no jagged edge
}

function part(columns, rows, surface) {
  const positions = new Float32Array((columns + 1) * (rows + 1) * 3);
  const folds = new Float32Array((columns + 1) * (rows + 1));
  const index = [];
  for (let j = 0, v = 0; j <= rows; j++) {
    const down = (j / rows) * Math.PI;
    for (let i = 0; i <= columns; i++, v++) {
      const round = ((i % columns) / columns) * TAU;
      const { p, fold } = surface([Math.sin(down) * Math.cos(round), Math.cos(down), Math.sin(down) * Math.sin(round)]);
      positions.set(p, v * 3);
      folds[v] = fold;
      if (i === columns || j === rows) continue;
      const below = v + columns + 1;
      index.push(v, v + 1, below, v + 1, below + 1, below);
    }
  }
  return { positions, folds, index };
}

function smooth(from, to, v) {
  const t = Math.min(1, Math.max(0, (v - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

function noise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const u = smooth(0, 1, x - xi), v = smooth(0, 1, y - yi), w = smooth(0, 1, z - zi);
  const mix = (a, b, t) => a + (b - a) * t;
  const row = (dy, dz) => mix(hash(xi, yi + dy, zi + dz), hash(xi + 1, yi + dy, zi + dz), u);
  return mix(mix(row(0, 0), row(1, 0), v), mix(row(0, 1), row(1, 1), v), w);
}

function hash(x, y, z) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
