// Deterministic pseudo-random helpers for the in-browser AI.
// A seeded PRNG keeps humanized autoplay reproducible: same chart + seed => same replay.

/** A function returning uniformly distributed floats in [0, 1). */
export type Rng = () => number;

/**
 * mulberry32: tiny, fast 32-bit PRNG with good statistical quality for games.
 * The seed is coerced to an unsigned 32-bit integer.
 */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Returns a sampler of normally distributed values N(mean, std²) driven by `rng`
 * (Box–Muller transform; the second variate of each pair is cached).
 */
export function gaussian(rng: Rng, mean = 0, std = 1): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return mean + std * v;
    }
    // 1 - rng() lies in (0, 1], so log() is always finite.
    const u = 1 - rng();
    const v = rng();
    const r = Math.sqrt(-2 * Math.log(u));
    const theta = 2 * Math.PI * v;
    spare = r * Math.sin(theta);
    return mean + std * r * Math.cos(theta);
  };
}
