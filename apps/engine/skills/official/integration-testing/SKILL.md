---
name: integration-testing
description: Use when testing how components work together across real boundaries such as databases, HTTP APIs, message queues or external services, including contract tests and Testcontainers.
---

# Integration Testing

## When to use

- Verifying behaviour that unit tests cannot: queries against a real database, API handlers end to end within the service, queue consumers, third-party contracts.

## Procedure

1. Decide the boundary under test and what stays real versus faked. Real: your database engine, your HTTP stack. Faked: third-party SaaS (use contract tests or a local emulator).
2. Provision dependencies reproducibly: Testcontainers, docker compose, or the framework's test database support. Never point integration tests at shared or production resources.
3. Isolate tests: a fresh schema or transaction per test (rolled back), unique identifiers per test run, no reliance on order.
4. Drive the system through its public interface (HTTP requests, published messages) and assert on responses and persisted state.
5. For external APIs, use consumer-driven contract tests (Pact or recorded fixtures validated against the provider schema).
6. Cover failure paths: dependency timeouts, 5xx responses, constraint violations, duplicate messages.
7. Keep the suite separable (tag or directory) so it can run in CI with dependencies available.

## Validation

- Suite passes from a clean checkout with one command.
- Re-running the suite twice in a row gives the same result (no leaked state).
