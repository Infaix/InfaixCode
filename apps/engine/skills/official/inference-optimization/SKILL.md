---
name: inference-optimization
description: Use when making model inference faster or cheaper, including quantisation, batching, KV cache, serving with vLLM, TensorRT or ONNX Runtime, and improving GPU utilisation.
---

# Inference Optimisation

## When to use

- Model serving is too slow, too expensive, or GPUs are under-utilised.

## Procedure

1. Measure first: time to first token, tokens per second per request, aggregate throughput, p95 latency, GPU utilisation and memory, at realistic concurrency and prompt lengths.
2. Find the bottleneck: compute-bound (high SM utilisation), memory-bandwidth-bound (typical for decoding), CPU or pre/post-processing bound, or queueing.
3. Serving engine: for LLMs use an engine with continuous batching and paged KV cache (vLLM, TGI, SGLang, TensorRT-LLM) rather than naive per-request generation.
4. Quantisation: try weight-only int8 or 4-bit (AWQ, GPTQ, GGUF for CPU or edge) and FP8 on supporting GPUs; always re-run the quality eval afterwards.
5. Batching and caching: tune max batch size and tokens; enable prefix caching for shared system prompts; speculative decoding where supported.
6. Non-LLM models: export to ONNX or TensorRT, use fused kernels, mixed precision, and dynamic batching (Triton Inference Server).
7. Right-size hardware: compare cost per 1,000 tokens or per request across GPU types and instance counts.
8. Change one variable at a time and record before and after numbers.

## Validation

- Benchmark at target concurrency meets latency and throughput goals.
- Quality eval after optimisation shows no regression beyond the agreed tolerance.
