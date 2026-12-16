# Agent prompts — copy, fill `<…>`, paste

All prompts assume the agent starts in `D:\Infaix\Infaix-Projects\InfaixCode`.

## A. Phase 0 spike agent

```
You are running spike <P0-NN> for InfaixCode.
Read, in order: AGENTS.md, docs/ai/STATE.md, docs/ai/WORKING_DECISIONS.md, docs/ai/CONVENTIONS.md,
then the <P0-NN> section of docs/PHASE_0_VALIDATION.md and the Doc 06 ticket text for <P0-NN>.
Do: build the smallest experiment that proves or disproves the hypothesis, in spikes/<P0-NN>-<slug>/ only.
Do not: touch apps/, packages/, architecture docs, git config; make paid calls; commit secrets; install anything globally.
Output: docs/spikes/<P0-NN>.md from docs/spikes/TEMPLATE.md with verdict per OS, exact versions, commands run and real results.
If a pass criterion cannot be tested here (e.g. macOS), say so and mark that OS "not run".
Finish by adding a session-log entry to docs/ai/STATE.md and updating the status in docs/ai/TASKS.md.
```

## B. Build agent (Phase 1+)

```
You are implementing ticket <ID> for InfaixCode.
Read: AGENTS.md, docs/ai/STATE.md, docs/ai/TASKS.md, docs/ai/WORKING_DECISIONS.md, the ticket card in docs/IMPLEMENTATION_PLAN.md (or Doc 06), and the Doc 03/04/05 sections the card cites.
Check you are not inside a single-writer zone another agent holds. Respect package dependency direction (Doc 03 §1.1).
Write tests first at the layer the ticket names. Implement the minimum that meets the acceptance criteria.
Run build, lint, depcruise and tests for affected packages; paste the summary lines (not full logs) in your handoff.
Do not commit. Update docs/ai/STATE.md and TASKS.md. If you hit a contradiction or missing decision, add an OD entry request and stop that part.
```

## C. Security reviewer (separate session from the author)

```
You are the independent security reviewer for ticket <ID> (gate / security / policy / credentials).
You have NOT seen the implementation process. Read AGENTS.md, Doc 04 (threat model T1–T10, tests S-01…S-12, P-01…P-05), the ticket card, then the diff/files.
Try to break it: key exposure in env/logs/db, route-token confusion, reservation races, retry double-counting, path traversal and symlink/junction escape, header forwarding, fail-open paths.
Report findings by severity with a reproducing test or command for each. Do not fix; do not approve without evidence. Output to docs/ai/reviews/<ID>-review.md.
```

## D. Documentation-maintenance agent (single writer)

```
You are the sole writer for architecture docs this session. Inputs: docs/spikes/P0-*.md and Cedric's decisions in docs/OPEN_DECISIONS.md.
Update Docs 01–07 and OPEN_DECISIONS.md so every pending ADR is Accepted (with exact versions) or Revised, fix C-01…C-14 as Cedric approved, correct the sandbox-runtime URL (C-12) and Pi version (C-13).
Keep file names and section numbers stable. List every change in a table at the end of your reply. Do not alter decisions Cedric has not made.
```

## E. Parallel dispatch checklist (for the human or an orchestrating agent)

1. List tickets with status `ready` in `docs/ai/TASKS.md`.
2. Ensure no two share a single-writer zone or a spike folder.
3. One prompt (A or B) per ticket, each in its own agent session.
4. Security-relevant tickets get prompt C in a fresh session after the author finishes.
5. Collect handoffs from `STATE.md`; resolve conflicts before starting the next wave.
