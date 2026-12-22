---
name: e2e-testing
description: Use when writing end-to-end browser tests with Playwright or Cypress that exercise complete user flows, including selectors, fixtures, auth setup and flake prevention.
---

# End-to-End Testing

## When to use

- Covering critical user journeys (sign-up, checkout, core workflow) through the real UI.

Do not use e2e tests for logic that unit or integration tests can cover more cheaply.

## Procedure

1. Pick the few journeys whose breakage would hurt most. E2E suites should be small and stable.
2. Use resilient locators: role and accessible name (`getByRole('button', { name: 'Save' })`), labels, or dedicated `data-testid`. Never CSS chains or nth-child.
3. Rely on auto-waiting assertions (`await expect(locator).toBeVisible()`); never fixed sleeps.
4. Set up state through APIs or fixtures, not through the UI, except for the flow under test. Reuse authenticated storage state.
5. Isolate data per test (unique users or records) so tests can run in parallel.
6. Capture traces, screenshots and video on failure for diagnosis.
7. Run against a production-like build, not the dev server, in CI.

## Validation

- Each test passes 10 times in a row locally (`--repeat-each=10`) before merging.
- Suite runs in CI with retries at most 1; any test needing retries is treated as flaky and fixed.
