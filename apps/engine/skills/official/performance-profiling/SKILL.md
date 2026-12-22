---
name: performance-profiling
description: Use when code is slow or uses too much memory or CPU, to profile, find the real bottleneck with flame graphs or tracing, optimise and verify with benchmarks.
---

# Performance Profiling

## When to use

- Latency, throughput, memory or frame-rate problems, or before optimising anything.

## Procedure

1. Define the metric and target (p95 latency under 200 ms, 60 fps on target hardware, under 500 MB RSS). Without a target, stop and ask.
2. Build a repeatable benchmark or load scenario that reproduces the problem with realistic data sizes. Record a baseline.
3. Profile before changing code. Pick the right tool: CPU sampling profiler (Chrome DevTools, `py-spy`, `perf`, `pprof`, dotTrace), memory heap snapshots, database query logs and `EXPLAIN`, engine profilers for games.
4. Read the flame graph for the widest frames in your code. Check for algorithmic issues first (O(n^2) loops, repeated work, N+1 queries), then I/O waits, then allocation and GC pressure.
5. Change one thing, re-run the benchmark, and keep the change only if it moves the metric meaningfully.
6. Prefer fixes that remove work (caching, batching, better algorithms, avoiding recomputation) over micro-optimisations.
7. Document the before and after numbers and the cause.

## Validation

- Benchmark shows the target is met, with numbers from the same machine and data as the baseline.
- Tests still pass; no correctness change was introduced for speed.
