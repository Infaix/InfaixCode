---
name: llm-application-development
description: Use when building applications on LLM APIs, including prompt design, tool or function calling, structured outputs, agents, streaming, cost control and failure handling.
---

# LLM Application Development

## When to use

- Integrating OpenAI, Anthropic, Gemini or local models; building agents or tool-using assistants; making LLM output reliable.

## Procedure

1. Read the provider SDK version in use and its current docs (APIs for tools and structured output change often).
2. Prompts: a clear role and task, explicit constraints, input clearly delimited from instructions, and 1-3 examples for non-obvious formats. Keep prompts in versioned files, not scattered strings.
3. Structured output: use the provider's JSON schema or tool-calling mode; still validate with a schema library and handle validation failure (retry with the error, then fall back).
4. Tools: small, well-named tools with typed parameters and descriptions that say when to use them; validate tool arguments; make side-effecting tools require confirmation where appropriate.
5. Agents: bound loops with a maximum step count and token budget; log every step; stop on repeated identical actions.
6. Reliability: timeouts, retries with backoff on rate limits and 5xx, streaming for long responses, graceful degradation.
7. Cost and latency: choose the smallest model that passes evals; cache stable prompt prefixes; trim context; batch where possible.
8. Safety: treat model output as untrusted input (no direct `eval`, SQL or shell); defend tool-using agents against prompt injection from retrieved content.

## Validation

- An eval set covers the main tasks and known failure cases; changes to prompts or models are compared on it.
- Malformed model output is handled without crashing.
