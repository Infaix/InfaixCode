---
name: cloud-infrastructure
description: Use when defining or changing cloud infrastructure with infrastructure as code (Terraform, OpenTofu, Pulumi, CDK) on AWS, Azure, GCP or Cloudflare, including networking, IAM and state management.
---

# Cloud Infrastructure

## When to use

- Provisioning or modifying cloud resources, IaC modules, environments, IAM policies.

## Procedure

1. Read the existing IaC layout: modules, environments, remote state backend, provider versions. Never change infrastructure outside IaC when IaC manages it.
2. Pin provider and module versions. Keep state remote, encrypted and locked.
3. Structure: reusable modules with typed variables and outputs; one root configuration per environment; no hardcoded account IDs or regions in modules.
4. Security defaults: least-privilege IAM scoped to specific resources and actions; private networking by default; encryption at rest and in transit; no public buckets unless explicitly required; secrets in a secret manager.
5. Always produce and read a plan before apply. Look for unintended destroys or replacements; protect stateful resources (`prevent_destroy`, deletion protection).
6. Tag resources for ownership and cost. Estimate cost impact for new resources (Infracost if available).
7. Apply to a non-production environment first.

## Validation

- `terraform fmt -check`, `terraform validate` (or tool equivalent) and a policy or security scanner (`tflint`, `checkov`, `tfsec`) pass.
- Plan output contains only the intended changes.
