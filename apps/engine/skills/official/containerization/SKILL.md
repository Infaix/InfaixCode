---
name: containerization
description: Use when writing Dockerfiles, docker compose setups or Kubernetes manifests and Helm charts, focusing on small secure images, reproducible builds and correct runtime configuration.
---

# Containerization

## When to use

- Containerising an app, fixing image builds, writing compose files for local development, or Kubernetes deployment manifests.

## Procedure

1. Dockerfile:
   - pin base images by version (and digest for production); prefer slim or distroless;
   - multi-stage builds: build tools in the builder, only runtime artefacts in the final stage;
   - order layers from least to most frequently changing; copy lockfiles and install dependencies before copying source;
   - run as a non-root user; set `WORKDIR`; use exec-form `CMD`/`ENTRYPOINT`;
   - add `.dockerignore` (exclude `.git`, `node_modules`, secrets, build output).
2. Configuration through environment variables; secrets through the orchestrator's secret mechanism or build secrets (`--mount=type=secret`), never baked into layers.
3. Health: expose a health endpoint; add `HEALTHCHECK` (compose) or liveness and readiness probes (Kubernetes) that test real readiness.
4. Compose: named volumes for data, explicit networks, `depends_on` with health conditions, a `.env.example`.
5. Kubernetes: resource requests and limits, `securityContext` (non-root, read-only root filesystem, drop capabilities), rolling update strategy, PodDisruptionBudget for critical services, config in ConfigMaps and Secrets.
6. Scan images (`docker scout`, `trivy`) and fix critical vulnerabilities.

## Validation

- Image builds from a clean cache and starts; health check passes.
- `hadolint` passes on the Dockerfile; `kubectl apply --dry-run=server` or `helm lint` passes on manifests.
