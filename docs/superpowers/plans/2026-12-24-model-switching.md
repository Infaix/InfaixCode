# Carry On With the Next Model: Implementation Plan

> **For agentic workers:** build it task by task with superpowers:executing-plans. Steps use checkboxes.

**Goal:** when a model cannot answer, the same run goes on with the next one in the user's order, within plans the user confirmed.

**Architecture:** the gate learns `plan` and sorts provider failures into reasons. The engine keeps the order, knows which models rest, and turns `auto` into a list. The loop in the worker moves down that list between two requests. The gate checks every request again and never changes the model.

**Tech stack:** Node 24 TypeScript without dependencies, Rust with GPUI 0.3.0.

**Spec:** `docs/superpowers/specs/2026-12-24-model-switching-design.md`

## Global constraints

- No paid call, also in tests: stand-in providers on 127.0.0.1 only. No new dependency.
- `plan` only for `opencode-go` and `nvidia`, at their own address or on this computer. Pay-per-use stays refused.
- NVIDIA: 40 requests a minute, waiting up to 10 s, then `busy`.
- Rest: the provider's time, else `busy` 1 min (third in a row 1 h), `used_up` 1 h, `down` 5 min; `key_refused`, `gone`, `not_allowed` until a sync, key or plan change.
- Unknown context size: 32,000. No em dashes in the app. Nothing is committed without Cedric's word.

## Review focus

- A provider that says "try again in 3 days" or sends a broken time: rest at most 24 h, never negative.
- The same model twice in the order: counted once.
- A model in the order that was removed by a sync: `not_allowed`, the next one goes on.
- Stop pressed while the change happens: the run ends as stopped, no further request.
- A 429 whose text holds a key: the key never reaches an event.

### Task 1: Plans in the gate

**Files:** modify `apps/gate/src/registry.ts`, `eligibility.ts`, `main.ts`, `apps/engine/src/server.ts`; create `apps/gate/src/plan.ts`; test `tests/p2-model-plan.test.ts`.
**Produces:** `planAllowed(kind: string, baseUrl: string): boolean`, `setProviderPlan(db, id, on): void`, `ProviderRow.plan: number`, `RouteInfo.plan?: boolean`, class `Pace { constructor(perMinute, clock?); take(maxWaitMs): number | undefined }` (ms to wait, undefined when too long). `PUT /v1/providers/:id {plan: boolean}`.

- [ ] Tests: NVIDIA without prices is refused, allowed as `plan` after the switch, still allowed after `upsertModels`; `setProviderPlan` throws for `openrouter` and for `opencode-go` at `https://evil.example`; `new Pace(2)` gives 0, 0, undefined for 10 s, 0 again after a minute; a plan request books $0 and real tokens.
- [ ] Watch them fail, build, watch them pass.

### Task 2: Reasons

**Files:** create `apps/gate/src/failure.ts`; modify `providers.ts` (`chat`), `main.ts`, `packages/runtime/src/gate-client.ts`; test `tests/p2-model-switch.test.ts`.
**Produces:** `type Why = "busy" | "used_up" | "key_refused" | "gone" | "down" | "not_allowed" | "your_limit"` in `packages/contracts`; `failureOf(status: number, body: string, retryAfter: string | null, now?: number): { why?: Why; retryAt?: string }`; `GateError.why?: Why`, `GateError.retryAt?: string`. Carried as `error.details.why` and `.retryAt`.

- [ ] Tests: one line per row of the spec's table, 400 gives no reason, "3 days" gives at most 24 h.

### Task 3: The order and the change

**Files:** create `apps/engine/src/selector.ts`; modify `packages/runtime/src/loop.ts`, `types.ts`, `apps/worker/src/main.ts`, `apps/engine/src/server.ts`, `supervisor.ts`, `harness.ts`, `complete.ts`, `packages/store` settings.
**Produces:** `AgentRunOptions.fallbacks?: Array<{ model: string; contextLimit?: number }>`; class `Selector { ready(order, now?): string[]; rest(model, why, retryAt?, now?): void; worked(model): void; wake(): void; state(order, now?): Array<{ model; why?; until? }> }`; setting `modelOrder: string[]`; event `model.switched {from, to, why, retryAt?}`; `GET/PUT /v1/models/order`, `POST /v1/models/order/try` (test message with a tool), `POST /v1/models/order/wake`.

- [ ] Tests: goes on at each reason; no change after shown text; a finished tool runs once; smaller next model is summarised; all resting sends nothing; a picked model does not change; stop during a change; a real engine, gate and worker with two stand-ins finish one job across a change.

### Task 4: Desktop

**Files:** `models_view.rs` (row "Automatic"), new `order_view.rs` (Settings, Models), `keys_view.rs` (plan switch), `main.rs`, `worker.rs`, `flow.rs`, `transcript_view.rs`.

- [ ] Tests: order moves and removes; the line for a change in plain words; "Go on with" offers the next one after the failed one.
- [ ] Click through in both themes and at 1040 x 640.

### Task 5: CLIs and browser

- [ ] `model.switched` shown as one line in `apps/cli-rs`, `apps/cli`, `app.js`; `--model auto` works.

### Task 6: Finish

- [ ] Full tests, independent review of the gate and the selector, docs (`STATE.md`, `TASKS.md`, desktop README, `DESIGN.md`), build and install.
