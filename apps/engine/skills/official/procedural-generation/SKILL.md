---
name: procedural-generation
description: Use when implementing procedural content generation such as terrain from noise, dungeons and levels, wave function collapse, loot tables or seeded randomness.
---

# Procedural Generation

## When to use

- Generating maps, terrain, levels, items or other content algorithmically.

## Procedure

1. Define constraints before algorithms: what must always be true (connectivity, reachable exits, difficulty curve, size bounds) and what should vary.
2. Make every generator deterministic from a seed. Use a seeded PRNG instance passed explicitly; never the global random source. Derive sub-seeds per chunk or system so changes in one system do not reshuffle others.
3. Choose the technique by content type:
   - terrain and biomes: layered noise (Perlin, Simplex, OpenSimplex) with octaves, then thresholds or curves;
   - dungeons: BSP partition or room placement plus corridors, or cellular automata for caves;
   - tile constraints: wave function collapse with backtracking limits;
   - items and loot: weighted tables with pity or guarantee rules.
4. Validate output in the generator (flood fill for connectivity, path existence, counts) and regenerate or repair on failure with a bounded retry count.
5. Generate in chunks or on a background thread for large worlds; cache by seed and coordinates.
6. Build a debug view (seed input, visual overlay) early; it pays for itself.

## Validation

- Same seed produces identical output across runs.
- Property tests over many seeds confirm the hard constraints (for example 1,000 seeds, 0 unreachable exits).
