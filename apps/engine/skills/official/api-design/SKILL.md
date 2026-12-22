---
name: api-design
description: Use when designing or changing an HTTP, GraphQL or gRPC API, including endpoints, request/response schemas, errors, pagination, versioning and webhooks.
---

# API Design

## When to use

- Adding or changing endpoints, schemas or webhooks.
- Writing an OpenAPI/GraphQL/proto contract before implementation.

## Procedure

1. Find existing API conventions in the codebase (naming, casing, error envelope, auth, pagination) and match them.
2. Model resources and operations from the consumer's point of view. Use nouns for REST resources and standard methods; avoid RPC-style verbs unless the codebase already uses them.
3. Define the contract first: paths, methods, request and response schemas with types, required fields and examples.
4. Errors: consistent envelope, correct status codes (400 validation, 401/403 auth, 404, 409 conflict, 422 semantic, 429 rate limit), machine-readable error codes.
5. Lists: cursor pagination for unbounded or changing data; document limits and sort order.
6. Mutations: make retries safe (idempotency keys for POST that create or charge).
7. Compatibility: additive changes only on existing versions. Breaking changes need a new version or a deprecation window.
8. Security: authenticate every endpoint, authorise per resource, validate and bound all input, never return secrets or internal IDs that leak data.
9. Webhooks: sign payloads, include event id and timestamp, document retry behaviour.

## Validation

- The contract validates (OpenAPI lint, GraphQL schema check, or `protoc`).
- Contract or integration tests cover success, validation error, auth failure and not-found for each new endpoint.
