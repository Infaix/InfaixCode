---
name: software-architecture
description: Use when designing a system or feature architecture, choosing module boundaries, or deciding between structural approaches (monolith vs services, layering, data flow) before implementation.
---

# Software Architecture

## When to use

- A feature spans several modules or introduces a new subsystem.
- The user asks how something should be structured, or an existing structure is blocking change.

Not for single-file changes or pure refactors inside one module (use `refactoring`).

## Procedure

1. Read the existing structure first: entry points, module layout, dependency direction, persistence and external integrations. Follow existing conventions unless they cause the problem.
2. State the requirements that drive the design: functional scope, expected scale, latency, consistency, team ownership, deployment constraints. Mark assumptions explicitly.
3. Propose at most three options. For each: components and responsibilities, data flow, interfaces between components, failure modes, and what it costs to change later.
4. Recommend one option and say why the others lose. Prefer the simplest design that meets the stated requirements.
5. Define the interfaces (function signatures, API contracts, events, schemas) before internals, so work can be split by ownership.
6. Produce an implementation order: smallest vertical slice first, then expansion. Note which files each step touches.
7. Record significant decisions as an ADR (load the `adr-template` reference).

## Validation

- Every requirement maps to a component.
- No circular dependencies between modules.
- Each implementation step can be tested on its own.
