// Pure math for the memory atlas layout: a seeded Johnson–Lindenstrauss random
// projection (cuts 1024-dim embeddings to a cheap working dimension) and power
// iteration to pull the top-3 principal components for the topic map. Seeded throughout so the same memories land in
// the same place across recomputes (stable layout, no UMAP-style reshuffle).

export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// dIn×dOut gaussian matrix, scaled so projected vectors keep comparable norms.
export function makeJL(dIn: number, dOut: number, seed: number): Float32Array {
  const rng = makeRng(seed);
  const m = new Float32Array(dIn * dOut);
  const scale = 1 / Math.sqrt(dOut);
  for (let i = 0; i < m.length; i++) m[i] = gaussian(rng) * scale;
  return m;
}

// Project one input vector through the JL matrix into `out` (length dOut).
export function project(vec: number[], jl: Float32Array, dIn: number, dOut: number, out: Float32Array): void {
  for (let j = 0; j < dOut; j++) out[j] = 0;
  for (let i = 0; i < dIn; i++) {
    const v = vec[i];
    if (v === 0) continue;
    const base = i * dOut;
    for (let j = 0; j < dOut; j++) out[j] += v * jl[base + j];
  }
}

// Top-3 eigenvectors of a dim×dim covariance matrix via power iteration with
// Gram–Schmidt deflation. dim is small (the JL working dimension), so this is
// cheap and dependency-free.
export function topEigenvectors(cov: Float64Array, dim: number, seed: number): Float64Array[] {
  const rng = makeRng(seed);
  const vecs: Float64Array[] = [];
  for (let c = 0; c < 3; c++) {
    let v = new Float64Array(dim);
    for (let i = 0; i < dim; i++) v[i] = rng() - 0.5;
    orthonormalize(v, vecs, dim);
    for (let iter = 0; iter < 60; iter++) {
      const w = new Float64Array(dim);
      for (let a = 0; a < dim; a++) {
        let s = 0;
        const row = a * dim;
        for (let b = 0; b < dim; b++) s += cov[row + b] * v[b];
        w[a] = s;
      }
      orthonormalize(w, vecs, dim);
      v = w;
    }
    vecs.push(v);
  }
  return vecs;
}

function orthonormalize(v: Float64Array, basis: Float64Array[], dim: number): void {
  for (const b of basis) {
    let dot = 0;
    for (let i = 0; i < dim; i++) dot += v[i] * b[i];
    for (let i = 0; i < dim; i++) v[i] -= dot * b[i];
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) v[i] /= norm;
}
