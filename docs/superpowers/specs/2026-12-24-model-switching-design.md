# Design: carry on with the next model

Status: approved by Cedric on 2026-12-24, with OD-34.
Part 1 of the AI hub. Part 2 (outside agents) is only outlined at the end and gets a design of its own.

## Why

Cedric wants one home for all his AIs. What made him change apps last time was "the models to use, and because one is free". So the first thing a hub must do is keep working when a model reaches its limit, using the plans and free keys he has: OpenCode Go (planned), OpenRouter's free models and NVIDIA's free models. It is for him now, friends soon, the public later.

## What exists today

- The gate (`apps/gate`) holds the keys, checks spending and makes every model call. It retries a busy model up to three times, then the run fails.
- The agent loop runs in the worker (`packages/runtime/src/loop.ts`) with one model for the whole run.
- **OpenCode Go and NVIDIA models are refused today, also with a working key.** NVIDIA's list has no prices ("unknown price"). Every model with a price is stored as `unclassified`, which the gate also refuses. Only models with a listed price of zero, and local ones, get through. Checked on 2026-12-24 with made-up model lists.
- The architecture says: the gate never changes the route, only the engine's selector may, and a free route never falls back to a paid one (Doc 04, ADR-013). This design keeps that.

## Goals

1. A list of models in Cedric's order. When one cannot answer, the same chat goes on with the next.
2. OpenCode Go and NVIDIA work once he has said that he has that plan or free access.
3. It never costs money beyond the plans he chose.
4. He always sees which model answered, and why it changed.

**Done when** InfaixCode fixes one real bug in itself on a free model, and in that job at least one change of model happens without the work being lost.

## Not in this part

Outside agents (Claude Code and others). Pay-per-use models. Choosing the best model for a task by itself. Waiting for hours until a limit resets, then going on. Changing models in inline code suggestions or in Compare.

It has failed if it ever spends money he did not agree to, changes model without saying so, or repeats work (runs a command twice) because of a change.

## Approaches considered

- **A. Our agent changes models by itself (this part).** Smallest, and our limits still apply. Cannot use Claude Pro or Cursor Pro.
- **B. Outside agents in our app.** Uses plans he already pays for, but each has rules and limits of its own that our spending caps cannot control.
- **C. Both in one list, A first.** Chosen by Cedric on 2026-12-24 ("Both, models first").

For where the change happens inside A: in the gate (simplest, but against the architecture rule), or by a fresh run in the engine (loses the steps already done in this run). Chosen: the engine hands the worker the allowed list, and the loop moves on between two requests. Finished steps stay, and every request is checked by the gate again.

## What Cedric sees

Model button in the message box, new first row:

```
 Automatic                        your order, carries on at a limit
   1  GLM            OpenCode Go
   2  Qwen (free)    OpenRouter   resting until 14:30
   3  Llama          NVIDIA
   Change the order
 ----------------------------------------------------------------
 Favourites, recent and providers, as now
```

In the chat, one quiet line where it happened:

```
 OpenCode Go reached its limit. Going on with Qwen (free) from OpenRouter.
```

- **Automatic** changes by itself. **A model he picked himself** never changes by itself: the chat stops and offers one button, "Go on with <next model>".
- Settings, Models: the order. Add, remove, move up and down, by mouse and keyboard. It says that the next provider gets the whole conversation, because that is what happens.
- Settings, API keys: under OpenCode Go "I pay for this plan", under NVIDIA "I have free access". Off until he turns it on, with one sentence on what it means.
- When no model is left: what each one said and when it can be tried again, with "Try again".
- The order starts empty. The app does not guess which models are good. With an empty order the row says "Set up your order" and cannot be chosen; a run that asks for `auto` anyway is refused with the same words.
- Adding a model to the order sends it one short test message that asks for a tool call. NVIDIA's list does not say which models can chat, and an agent is no use without tools. A model that fails is not added, and the app says why.

## How it works

**Plans.** A provider entry gets `plan` (off or on). It can only be turned on for `opencode-go` and `nvidia` at the provider's own web address (or a program on this computer, as the key rule already allows). The gate then accepts that provider's chat models as a new kind, `plan`: no price needed, counted as $0, tokens still counted. The switch is stored with the provider entry and read at every request, so a model sync cannot change it. NVIDIA is held to 40 requests a minute in the gate (ADR-019): a request over that waits up to ten seconds, then counts as `busy`. Paid OpenRouter, OpenAI and DeepSeek models stay refused.

OpenCode has its own switch, "Use balance", that goes on at normal prices after the limit. The app cannot see it, so the plan setting tells him to leave it off.

**Reasons.** Today every provider failure reaches the loop as a 502 with text. The gate knows the provider's real answer, so it is the gate that sorts it, and adds the reason, the provider's status and a time to try again to its own error. The "From" column is what the provider sent to the gate. When a 429 does not clearly name a quota, it is `busy`; a third `busy` in a row on one model rests it for an hour. What OpenCode Go and NVIDIA really send at a limit is not known yet: the first real job records it, without keys, and the wording is adjusted then.

| Reason | From | Automatic goes on? |
|---|---|---|
| `busy` | 429 after the gate's own retries | yes |
| `used_up` | 402, or 429 that names a quota, day or credit | yes |
| `key_refused` | 401, 403 | yes, and says to check the key |
| `gone` | 404, model not found | yes |
| `down` | no connection, 5xx before any text | yes, as nothing in the list costs per request |
| `not_allowed` | the gate's own refusal of this model (price, plan off, no key) | yes, and says why |
| `your_limit` | the gate's refusal for a day, session or subagent cap | no: that cap is meant to stop the run |
| anything else | bad request, too long, stopped by the user | no, as now |

**The list.** The engine stores it in its settings, so the app, both CLIs, goals, team flows and subagents share it. `auto` is a model name the engine understands. At the start of a run it turns `auto` into the list, without models that are resting, each with its context size. Where a provider does not give a size, 32,000 is assumed, as now: too small only means an earlier summary, too large would end the run. If all are resting, nothing is sent; the user sees the list with times and "Try again", which tries once from the top.

**The change.** In the loop, when a request fails with one of the reasons above and no text of that reply was shown, the loop takes the next model, sets its context size, shortens the conversation if it no longer fits, and sends the same request. Tool results are already in the conversation, so nothing runs twice. If part of the reply was already shown, the run stops as now, with the button.

**Resting.** The engine remembers until when a model rests: the time the provider gave, or else one minute for `busy`, one hour for `used_up`, five minutes for `down`. `key_refused`, `gone` and `not_allowed` rest until the next sync, key change or plan change. Kept in memory only. A run stays on its new model until it ends. The next message starts at the top of the order again.

**Events.** `model.switched` with from, to and reason: stored, shown in the chat, the activity list and all clients. No provider text in it that could hold a key (`redactSecrets`).

## Safety

- Every request still passes the gate's checks. The list gives no rights: a model that needs money is refused wherever it stands.
- `auto` never adds models by itself.
- A program that holds the engine's access token could turn a plan on. It can then only use up that plan, not spend money, as long as "Use balance" is off.
- Changes in the gate need a review by another agent session (AGENTS.md).
- ADR-013 allows only four kinds of model: `local`, `verified_free`, `promo_verified` and `paid_approved`. `plan` would be a fifth, so it needs a new decision, **OD-34**: a plan the user confirmed counts as covered. Written down once this design is approved.

## Tests

With stand-in providers on this computer, which the gate already accepts as a provider's address, never a paid call: each reason in the table; no change after shown text; a finished tool step is not run again; a smaller next model; all models resting; a picked model does not change; plan off, plan on at a foreign address, paid model in the list (all refused); 40 a minute; two runs at once; stop during a change. Then one real job on Cedric's own free key, started by him.

## Left to the builder

Names of fields and files, the exact wording and layout within `DESIGN.md`, where the counters live, and the order of the work, as long as plans in the gate come first.

## Later parts, in order

2. Outside agents over ACP: Claude Code first (installed, uses his Claude Pro limits), then OpenCode. Google's and Grok's CLIs only after a test. Before friends use it, check Anthropic's rules again.
3. Handing a job from one agent to another, two agents on one job, mixed teams.
4. InfaixCode working on itself in its own copy, with the sandbox (OD-27) before any unwatched run. It may do everything in its copy and asks once before the working app is replaced or anything goes to GitHub.
5. Installer, first-run guide and signed updates (OD-29) before friends join.
