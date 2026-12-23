# VibeAudit — Run Lifecycle (end to end)

> The reference for what happens between a click on **Run audit** and the final report.
> It traces the control flow through the API → queues → runner → refinement → reconcile → UI.
> Keep it in sync with `src/lib/audit/` and `src/lib/queue/` when the pipeline changes.

The caller-facing API contract (polling, response shapes, status fields) lives in `docs/00_reference/API.md`. This page is the internal run-state and recovery reference.

---

## Status Machine

| Status | Meaning | Possible next statuses | Recovery action |
|---|---|---|---|
| `PREPARING_CLONE` | The run exists and the repo-clone queue is preparing source code. | `PREPARING_CLONE`, `PREPARING_INDEX`, `PREPARING_PROMPTS`, `PREPARING_CHECKLIST`, `PENDING`, `FAILED`, `CANCELED` | If stale for more than 10 min, the watchdog re-queues repo-clone through `requeueForPhase`. Check the clone worker logs and the GitHub/filesystem credentials. |
| `PREPARING_INDEX` | The source is available; graph indexing is preparing audit context. | `PREPARING_INDEX`, `PREPARING_PROMPTS`, `PREPARING_CHECKLIST`, `PENDING`, `FAILED`, `CANCELED` | If stale for more than 10 min, the watchdog re-queues graph-index. Check the graph-index worker logs and repository size/path failures. |
| `PREPARING_PROMPTS` | Prompt generation is creating or refreshing stack-specific prompt configs. | `PREPARING_PROMPTS`, `PREPARING_CHECKLIST`, `PENDING`, `FAILED`, `CANCELED` | If stale for more than 10 min, the watchdog re-queues prompt-generation. Check the prompt-generation worker logs and LLM credential/cap errors. |
| `PREPARING_CHECKLIST` | Compiled-checklist mode: the project's checklist is compiling. Progress-tracked. UI label "Compiling checklist…". | `PREPARING_CHECKLIST`, `AWAITING_CHECKLIST_APPROVAL`, `PENDING`, `FAILED`, `CANCELED` | Uses the 10-min PREPARING window. `requeueForPhase` has no checklist branch, so a stale run goes back to the audit queue with `continueRun: true`. After max retries the run fails with `failedPhase = CHECKLIST_COMPILE`. |
| `AWAITING_CHECKLIST_APPROVAL` | Compiled-checklist mode: the compiled list waits for the user's approval, for hours or days. UI label "Waiting for your approval". **Not** in `ACTIVE_AUDIT_STATUSES`, so the watchdog never touches it. It is in `RUN_SLOT_STATUSES`, so it still holds the project's single run slot. | `PENDING` (on approval), `FAILED`, `CANCELED` | No automatic recovery, by design. The user approves the list or cancels the run (`POST /api/runs/[id]/cancel`). |
| `PENDING` | Prep is complete and the audit job is queued or about to start. In checklist mode a failure here or later can carry `failedPhase = CHECKS`. | `RUNNING`, `FAILED`, `CANCELED` | If stale for more than 60 min, the watchdog re-queues the audit queue with `continueRun: true`. Check BullMQ/Redis and the audit worker. |
| `RUNNING` | Domain prompts are executing and findings are being persisted. | `RUNNING`, `PARSING`, `FAILED`, `CANCELED` | If stale for more than 60 min, the watchdog re-queues the audit queue with `continueRun: true`. Check the per-domain logs, the engine health and the heartbeat writes. |
| `PARSING` | Domain output is being parsed and scored. | `REFINING`, `COMPLETED`, `FAILED`, `CANCELED` | If stale for more than 60 min, the watchdog resumes through the audit worker. Check parser errors and malformed LLM output. |
| `REFINING` | Refinement is cleaning, grounding, reviewing, deduping, hiding and rescoring findings. | `REFINING`, `RECONCILING`, `COMPLETED`, `FAILED`, `CANCELED` | If stale for more than 60 min, the watchdog resumes refinement through the audit worker. Check the refinement rule logs and reviewer budget/credential errors. |
| `RECONCILING` | Comparative-only phase: the previous run's visible findings are re-verified and merged with this run. | `RECONCILING`, `COMPLETED`, `FAILED`, `CANCELED` | If stale for more than 60 min, the watchdog resumes reconciliation. Check the lineage matching logs and semantic-match budget errors. |
| `COMPLETED` | Terminal success. The report is ready. | None | No recovery needed. Debug the report API if the UI data looks wrong. |
| `FAILED` | Terminal failure. The run stopped after an unrecoverable phase error or after max watchdog retries. | None | Inspect `failedPhase`, `errorMessage`, the worker logs and `retryCount`. Start a new run after you fix the root cause. |
| `CANCELED` | Terminal, user-initiated stop. | None | No automatic recovery. Start a new run if you still need the audit. |

`RUN_TRANSITIONS` in `src/lib/audit/run-statuses.ts` is the allowed-transition table. `transitionRun()` (`src/lib/audit/run-transitions.ts`) applies a status change only when the current status is a valid source.

The two checklist statuses exist in the schema, the transition table, the watchdog and the UI labels. In this build no route or worker moves a run into them yet (see `ARCHITECTURE.md` → "Checklist Engine").

### Status sets (`src/lib/audit/run-statuses.ts`)

- `ACTIVE_AUDIT_STATUSES`: every `PREPARING_*` status (including `PREPARING_CHECKLIST`) plus `PENDING`, `RUNNING`, `PARSING`, `REFINING` and `RECONCILING`. The watchdog scans exactly this set.
- `PROGRESS_TRACKED_STATUSES` (`PREPARING_PROMPTS`, `PREPARING_CHECKLIST`, `RUNNING`, `PARSING`, `REFINING`, `RECONCILING`) and `OPAQUE_PROGRESS_STATUSES` (`PREPARING_CLONE`, `PREPARING_INDEX`, `PENDING`) partition the active set. The watchdog measures staleness on `lastProgressAt` for the first group and on `updatedAt` for the second.
- `RUN_SLOT_STATUSES`: `ACTIVE_AUDIT_STATUSES` plus `AWAITING_CHECKLIST_APPROVAL`, nothing else. The partial unique index `audit_runs_one_active_per_project` enumerates exactly this set (guarded by `tests/db/run-slot-index.test.ts`). `FAILED` and `CANCELED` are reachable from every status in it. Check membership with `isRunSlotStatus()`.

### Recovery Table

| Symptom | Check | Fix |
|---|---|---|
| Run stuck in `PREPARING_CLONE` for more than 10 min | `repo-clone` worker logs, GitHub installation/PAT status, filesystem path access, `retryCount` | Fix the credentials or the path, then let the watchdog re-queue or start a fresh run. |
| Run stuck in `PREPARING_INDEX` for more than 10 min | `graph-index` worker logs, repo size, graph-index queue depth | Restart the worker if it is dead; fix indexing errors if the logs show a deterministic failure. |
| Run stuck in `PREPARING_PROMPTS` for more than 10 min | prompt-generation worker logs, Anthropic/BYOK/CLI engine availability, cap/BYOK preflight errors | Fix the credentials, cap or engine config; the watchdog re-queues until max retries. |
| Run sits in `AWAITING_CHECKLIST_APPROVAL` | Nothing is stuck: the run waits for the user to approve the checklist | The user approves the list or cancels the run. The watchdog ignores this status by design. |
| Run stuck in `PENDING` for more than 60 min | `audit-runs` queue depth, Redis connection, worker process status | Start or restart the worker; the watchdog re-queues with `continueRun: true`. |
| Run stuck in `RUNNING` for more than 60 min | runner logs, engine timeout, heartbeat writes on `audit_runs.lastProgressAt` | Fix the engine or worker issue; the watchdog resumes the incomplete domains. |
| Run stuck in `PARSING` for more than 60 min | parser logs, malformed domain output, DB write errors | Fix the parser/DB failure; start a new run if the run has already failed. |
| Run stuck in `REFINING` for more than 60 min | refinement logs, reviewer budget, Redis cache, quality LLM route | Fix the reviewer/quality route or the budget; the watchdog resumes through the audit worker. |
| Run stuck in `RECONCILING` for more than 60 min | lineage reconcile logs, semantic matcher budget/cache, previous run availability | Fix the reconcile failure; the watchdog resumes through the idempotent `reconcileCrossRun`. |
| Run fails after repeated watchdog attempts | `retryCount` reached `WATCHDOG_MAX_RETRIES` (3), `failedPhase`, `errorMessage` | Fix the failed phase and start a new run. The watchdog does not revive terminal runs. |

The watchdog pages through all candidates, including runs behind the first hundred. A disconnected project fails on its first stale scan. For other projects it confirms the same progress snapshot twice and checks the waiting jobs before spending a retry. Every phase uses `<runId>-watchdog-retry-<n>`. The counter advances only after enqueue succeeds. An enqueue failure leaves the snapshot available for the next scan.

### Cancel

`POST /api/runs/[id]/cancel` writes `CANCELED` and removes the run's queued jobs. A finished run (`COMPLETED`, `FAILED`) cannot be canceled: the route answers 409.

**Canceled is terminal.**

- Nothing writes to a `CANCELED` run after the cancel. `run-heartbeat` refuses a `CANCELED` or `FAILED` run (`WRITE_CLOSED_STATUSES` in `src/lib/audit/run-statuses.ts`). A `COMPLETED` run that a single-domain re-audit or a refinement re-run re-scores stays writable, so its clocks keep moving. The graph-index heartbeat writes only to an active run. The run-row write in the refinement transaction (`persistRefinement()`) and in the reconcile transaction is conditional on the status: on a `CANCELED` or `FAILED` run it updates no row, and the whole transaction rolls back. A `COMPLETED` run stays writable, for refinement re-runs.
- A cancel is not a failure. The cancel route writes `errorMessage: "Canceled by user"`, `canceledAt`, `canceledBy` and `completedAt`. No worker writes a `failedPhase` or an error message over them, refinement writes no `FAILED` row, and no failure email goes out. The worker sends the failure effects only when its transition to `FAILED` succeeds. On a cancel error it does not try that transition.
- The watchdog does not scan a `CANCELED` run. A job queued before the cancel stops at the worker's start guard.

**One watcher per job.** `watchRunCancellation()` (`src/lib/audit/run-cancellation.ts`) reads the run's status at start, then every 15 s (`CANCELLATION_POLL_MS`). It aborts its signal on any terminal status.

- The audit worker creates one watcher for the whole job: phase detection, the domains, parsing, refinement and reconcile. It passes the signal to `runAudit()`, `refineAuditRun()` and `reconcileCrossRun()`, on the `REFINING` and `RECONCILING` resume paths too. It stops the watcher in a `finally`.
- `runAudit()` and `refineAuditRun()` create their own watcher only when the caller passes no signal. `refineAuditRun()` also skips it on a `COMPLETED` run.
- A single-domain re-audit creates a watcher when it creates the run or gets an active run. A re-audit of a `COMPLETED` run and the admin refinement re-run create no watcher: the watcher aborts on `COMPLETED` at once.
- The clone, prompt-generation and graph-index workers each create their own watcher when the job has an `auditRunId`.

**Catches.** A catch that absorbs the error of one unit (a domain, a rule, a reviewer call, a match) rethrows a cancel. `rethrowIfCanceled()` (`src/lib/audit/cancellation.ts`) rethrows an `AuditCanceledError` as is. It turns any other error caught after the signal aborted into an `AuditCanceledError`: on the API engines the abort leaves the SDK as the SDK's own error class.

| Cancel during | Behavior |
|---|---|
| `PREPARING_CLONE` | The watcher stops the Git group or the filesystem build. Git gets SIGTERM and then SIGKILL after 5 seconds if needed. The worker waits for the group before cleanup. A canceled build leaves the previous filesystem copy in place. The project goes back to rest, by the rules of the next row. A cancel cleanup in the clone worker that fails is logged and leaves the status as it is; it never marks the clone `FAILED`. A finished clone writes `READY` or `INDEXING` before the first check, so a cancel return does not find `CLONING`; the conditional `CLONING → PENDING` write only guards that case. |
| `PREPARING_INDEX` | The full indexing step has a 20-minute deadline independent of its 60-second heartbeat. The graph-index watcher checks for cancellation every 15 seconds. The indexer process gets SIGTERM, then SIGKILL after 5 s (`CLI_KILL_GRACE_MS`). A rebuild of an old clone or working copy at the start of the step stops too. The interrupted index (`GraphIndexRun`) becomes `SKIPPED`. Nothing becomes `FAILED` and no email goes out, also when the index fails before the watcher sees the cancel. The project goes back to rest: `repoStatus` `INDEXING → READY` (`leaveIndexingAtRest` in `src/lib/queue/project-at-rest.ts`), from the clone worker, from the graph-index worker that stops or whose entry transition is refused, and from the cancel sweep that removes a queued index job. Only the last owner of the index step writes `READY`: while another graph-index job of the project runs or waits, or a live run of the project exists, `INDEXING` stays, and that owner ends it. A graph-index job that stops, or whose entry transition is refused, marks itself (`REFUSED_INDEX_ENTRY`) and owns no step. A cancel cleanup in the graph-index worker that fails is logged, and the project can stay `INDEXING` until the next launch. |
| `PREPARING_PROMPTS` | The prompt-generation watcher aborts within 15 s. A CLI process gets SIGTERM, then SIGKILL after 5 s (`CLI_KILL_GRACE_MS`). `promptGenerationStatus` goes back to `PENDING` with no error, also when the job stops at its entry transition. The prompts already generated stay. The next run reads prompt coverage, not the status: it generates prompts only when an active domain has none. The project badge shows "Generating prompts..." only for `GENERATING`. |
| Phase detection | The detection call stops. The run does not fall back to the default phases: it stops. |
| `RUNNING`, `PARSING` | The in-flight LLM calls stop. A canceled domain writes no failure placeholder. No further domain or phase starts, and the run does not move to `PARSING`. |
| `REFINING` | The pipeline checks the signal before each rule. The reviewer rule's calls take the signal and stop; the local rules run to their end. The per-rule catch lets the cancel through (`rethrowIfCanceled`), so no later rule runs and no further reviewer call starts. `persistRefinement()` writes nothing. `AuditRefinementRun` does not become `FAILED`. |
| `RECONCILING` | `reconcileCrossRun()` stops between its steps and in the semantic match. Its final write does not land on a `CANCELED` run. `reconciledAt` stays null. |
| Refinement transaction in flight | The cancel commits first: the conditional run-row write updates no row, and the whole transaction rolls back. The transaction commits first: the cancel waits for the row lock, then writes `CANCELED`. The refinement data stays and does not change the status. |
| `AWAITING_CHECKLIST_APPROVAL` | No job runs. The cancel writes the status and its own fields; no worker writes after it. |

**Between the audit and `REFINING`.** There is no detached engine work here. `finalizeChecklistRun()` and the `PARSING` step make no LLM call, so there is nothing for a cancel to stop.

**Calls from a web route.** Five engine calls run in a web route, not in a worker job: phase detection (`POST /api/projects/{id}/detect-phases`), the domain match of the compare page (`POST /api/runs/{id}/domains/{domain}/compare/{olderResultId}/match`), the generation of one prompt (`POST /api/projects/{id}/prompt-configs/generate-one`), the manual re-check (`POST /api/runs/{id}/rescan`) and the super-admin refinement rerun (`POST /api/admin/audit-runs/{id}/refinement/rerun`). No job owns them, so no watcher stops them and a run cancel does not reach them. Their timeout ends them: phase detection after 120 s; the domain match after 90 s on an API engine and 180 s on a CLI; one prompt after 900 s on a CLI and 120 s on an API engine. The re-check and the rerun make one model call per batch. Each attempt of a batch call has its own timeout: a re-check attempt ends after 90 s on an API engine and 180 s on a CLI, a reviewer attempt after 30 s and 60 s. Their call caps bound the number of batches. The re-check also stops when it loses its lease. On the Anthropic API engines, a phase detection, a prompt, a re-check batch or a reviewer batch that times out gets one more attempt, so a re-check batch can run about 180 s there and a reviewer batch about 60 s.

**Run lock collision.** Before it starts a run, the audit worker takes a Postgres advisory lock on the run (`acquireRunLock()` in `src/lib/queue/run-lock.ts`). The lock key is a 32-bit hash of the run id, so two runs can share it. When the jobs of two such runs overlap, the second job skips its run ("run lock already held"). The run keeps its status, and the watchdog puts it back on the queue when it goes stale, like any stale run: up to `WATCHDOG_MAX_RETRIES` (3) times, then it marks the run `FAILED`.

---

## Walkthrough

```
Run → PENDING → RUNNING (16 domains in 6 phases)
    → PARSING (grades)
    → REFINING (6 rule phases)
    → [RECONCILING, comparative runs only]
    → COMPLETED
```

The UI uses no WebSocket. The run page polls `GET /api/runs/{id}` every 5 s.

### 1. Click → API

The **Run audit** button (`src/components/audit/run-button.tsx`) calls `startAuditRun()` on the project page (`src/app/(dashboard)/projects/[projectSlug]/page.tsx`), which sends `POST /api/projects/{id}/runs`.

**Before the click — the pre-run estimate.** The button first fetches an estimate from `GET /api/projects/{id}/runs/estimate` (`computeRunEstimate()` in `src/lib/usage/run-estimate.ts`). On the **first run** a confirm dialog shows the range (`~tokens · ~$low–$high`). On **later runs** the range sits on the button, and one click starts the run. On `codex_cli` only tokens show (no `$`).

The route handler (`src/app/api/projects/[id]/runs/route.ts`) runs these steps in order:

- **Auth + ownership.** Checks the session and that the project belongs to the user. A disconnected GitHub source is refused.
- **One run per project.** If the project already has a run in an active status (`ACTIVE_AUDIT_STATUSES`), the route returns that run (`200 { existing: true, … }`) instead of starting a second one. A single-domain re-audit in progress returns `409`.
- **Per-user rate limit.** `enforceUserRateLimit` with `RATE_LIMIT_AUDIT_TRIGGER_PER_MIN`.
- **Engine.** Only a super-admin may pick the engine; everyone else gets the configured engine.
- **Branch.** The user can pick a branch on the "Next run" strip (`src/components/redesign/projects/branch-picker.tsx`, `GET /api/projects/{id}/branches`). The choice goes with this launch only. `resolveLaunchBranch()` (`src/lib/repo/project-branches.ts`) checks a named branch on the source before the run row exists: a missing branch answers `400 branch_not_found`. The run stores the branch in `AuditRun.branch`, and `AuditRun.offMain` when it is not the project's main branch. A request with no branch stores `null`: the run reads the main branch. A plain folder has no branches and ignores the request. See "Runs off the main branch" below.
- **Comparative, opt-in.** Only when the request has `comparative: true` AND the project has a previous `COMPLETED` run on the same branch, the route links `previousRunId` to the one that completed last (`findComparativeBaseline()` in `src/lib/audit/run-baseline.ts`). The estimate and the "Track changes since run #N" toggle read the same run. A run with no stored branch counts as the project's branch. A plain folder has no branches, so any completed run counts. That adds the reconcile phase later. Without the flag the run is standalone: no `previousRunId`, no reconcile cost.
- **Estimate, persisted.** The route recomputes the estimate on the server (`computeRunEstimate`, never the client value) and stores it on the `AuditRun` (`estimatedCostUsd`, low/high, `estimatedTokens`, `estimateBasis`). On `codex_cli` the `$` fields stay `null`.
- **Launch gate.** `resolveLaunchGate()` (`src/lib/audit/launch-gate.ts`) resolves the engine, checks the BYOK key (`checkByokKeyPreflight`) and enforces the cap on the instance key (`assertWithinCap` → `402 CAP_EXCEEDED`). Rules: `docs/00_reference/BUSINESS_RULES.md`.
- **Start phase.** `derivePhase()` (`src/lib/audit/derive-phase.ts`) picks the first status. The run is created, then `enqueueForPhase()` hands it to a queue. If the enqueue fails, the route moves the new run to `FAILED`.

### 2. Start phase

`derivePhase()` picks the first status from the project's state:

| Project state | First status | Queue |
|---|---|---|
| GitHub repo not cloned yet, mid-clone, or last clone failed | `PREPARING_CLONE` | repo-clone |
| Graph indexing is on and the graph is missing or being built | `PREPARING_INDEX` | graph-index |
| An active domain has no prompt config for this project (`projectNeedsPromptGeneration`) | `PREPARING_PROMPTS` | prompt-generation |
| **Everything ready** | **`PENDING`** | audit (direct) |

`enqueueForPhase()` (`src/lib/queue/enqueue-for-phase.ts`) puts the job on the matching queue.

Every phase reads the branch of the run (`branchOfRun()` in `src/lib/audit/run-branch.ts`): the clone or the working copy, the prompt generation, and the audit. The job carries only the run id, so a retry, a continue and a watchdog recovery read the same branch. A GitHub project has one clone, and it stays on the branch of the last run, re-audit or re-check. The clone phase reuses it only when it is at the run's own commit. A READY project skips that phase, so the prompt-generation worker moves the clone first (`ensureCloneOnBranch()` in `src/lib/github/fetch-project.ts`).

**When you re-run an existing project**, everything is usually ready, so the run starts at `PENDING` on the audit queue. The prep chain (clone → graph → prompts) runs only on the first run or when something is missing. Each worker hands off to the next one (`repo-clone-worker.ts` → `graph-index-worker.ts` → `prompt-generation-worker.ts` → audit queue).

#### Runs off the main branch

A run with `AuditRun.offMain = true` audits a branch other than the project's main branch (`Project.branch`).

- It never changes the grade, the counts or the score evolution of the project. `LAST_COMPLETED_RUN_ARGS` (`src/lib/findings/live-counts.ts`) filters on `offMain: false`.
- The run list, the run page, the run switcher, the compare page and the dashboard show its code as `branch@sha` (`runSourceLabel()` in `src/lib/audit/run-source-label.ts`) and the note "not on main".
- A project whose only completed runs are off the main branch shows no grade and says why (`hasOnlyOffMainRuns`).
- It can be the baseline of a comparative run on its own branch.
- `offMain` is set at launch. A later change of the main branch does not rewrite old runs.
- A single-domain re-audit gives a run a new `completedAt` only when no newer run comes before it: on its branch (the baseline order) or, for a run on the main branch, in the order that gives the project's grade (`isSupersededRun()` in `src/lib/audit/run-baseline.ts`).
- Prompts, checklists and accepted risks stay on the project. All branches share them. The project's code graph is shared too: a run on another commit indexes again.

### 3. The audit worker — `runAudit()`

The job reaches `src/lib/queue/audit-worker.ts`, which calls `runAudit()` (`src/lib/audit/runner.ts`).

- **Idempotency.** A terminal run (`COMPLETED`, `FAILED`, `CANCELED`) is never reprocessed.
- **Resume branches.** If the status is already `REFINING` or `RECONCILING`, the worker re-enters only that phase (both are idempotent). `continueRun: true` resumes the domains that did not finish.
- The status moves `PENDING → RUNNING`.
- For a GitHub repo, the runner fetches the latest code of the branch (`fetchLatestForProject`).
- `runStaticAnalyzers()` runs the static analyzers. Their findings are extra evidence and are persisted next to the LLM findings.
- When `AuditRun.compiledDomains` is non-empty, `prepareChecklistRun()` sets up the compiled-checklist domains (see `ARCHITECTURE.md`).

**The 16 domains run in 6 phases** (`DEFAULT_AUDIT_PHASES`, or the project's stored `auditPhases`). Inside a phase, domains run in parallel on the API engines and one after another on the CLI engines:

1. Architecture
2. Security + Code Quality
3. Performance + Scalability + Error Handling
4. Testing + DevOps + Dependencies
5. Business Rules + API Docs + Accessibility + Data Management
6. Integrations + Logging + System Guide

For each domain, `runDomain()` builds the context and the prompt, calls the engine, checks how the answer ended, parses it, checks that the import holds every finding, computes the grade, redacts secrets (`redactSecrets()`), and saves one `AuditResult` plus one `Finding` per issue (C-01, H-02, …). Usage goes to `ApiUsage`. A heartbeat advances `lastProgressAt` each time a domain finishes.

Both checks (`src/lib/audit/answer-integrity.ts`, [ADR-47](decisions/ADR-47-domain-certified-only-with-proof-of-a-complete-answer.md)) run before the grade and before the first write. The first one runs before the parse. It refuses an answer with no text and an answer that the engine reports as interrupted. The second one runs after the parse. It refuses a report with findings that the import could not read, and a report that does not prove its end. When the engine gives no end signal, the last section must be `## Coverage`. A text that was cut after this heading still passes. A refused answer fails the domain with a fixed public sentence, no grade and no LLM findings. The runner does not call the engine again. The paid call leaves one `ApiUsage` row with `lostWork` and the reason `integrity:<reason>`.

At the end the run moves to `PARSING` and `computeRunOverallGrade()` (`src/lib/audit/run-overall-grade.ts`) computes the overall grade. The domains of the run are those of `AuditRun.phasePlan`, plus the domain of any live result outside the plan. If more than half of them have no valid result, the run becomes `FAILED`. A completed run with a failed or a missing domain is a partial run: it has no overall grade, score or cleanup effort, and its valid domains keep their grades ([ADR-45](decisions/ADR-45-one-rule-says-when-a-domain-result-is-valid.md), [ADR-46](decisions/ADR-46-a-partial-run-has-no-overall-grade.md)). A successful re-audit of the last such domain brings the overall grade back.

### 4. Refinement (`REFINING`)

After parsing, the worker moves the run to `REFINING` and calls `refineAuditRun()` (`src/lib/audit/refinement/`). Six phases run in a fixed order (`RULE_PHASE_ORDER` in `src/lib/audit/refinement/rules/registry.ts`):

1. **format** — cleans the LLM markdown (preambles, code fences, frontmatter, placeholder paths).
2. **evidence** — checks on disk that the cited path and line exist (grounding against hallucination).
3. **reviewer** — for weak-evidence and HIGH/CRITICAL findings, an LLM confirms or rejects the claim through `sendQualityPrompt`, on the run's engine and key (BYOK included). A verdict counts only when its citation is in the snippet; without one it is `UNCERTAIN`, which changes neither the quality status nor the visibility. The result is cached in Redis for 30 days, per project. `AUDIT_REFINEMENT_REVIEWER_BUDGET_USD` bounds only the calls on the instance key; CLI and BYOK calls skip that budget.
4. **dedupe** — removes cross-domain duplicates by fingerprint.
5. **visibility** — hides contradicted and weak-evidence findings. After the reviewer, a finding is hidden when the deterministic rules find weak evidence and the reviewer does not verify it, or when the reviewer cites the code that contradicts it (see "Reviewer visibility" in `BUSINESS_RULES.md`).
6. **scoring** — recomputes the per-domain grades and the overall grade on the visible findings. A failed domain gets no grade, also when it has static findings, and a partial run gets no overall grade.

> **Raw-immutability invariant:** refinement NEVER overwrites `Finding.description`, `suggestion` or `codeSnippet`. The one deliberate exception is secrets, redacted **in place at the write boundary**: `redactSecrets()` (`src/lib/audit/secret-redaction.ts`) runs in `runDomain()` and `persistStaticFindingsForResult()` before the first DB write. The cleartext value never reaches Postgres, and nothing is masked at read time.

A failing rule downgrades the refinement to `PARTIAL_FAILED`. An engine-level failure sets `AuditRefinementRun.status = FAILED`, but the run still completes and readers fall back to the raw grades and findings. A cancel is neither: refinement stops and writes nothing (see "Cancel").

A refined run keeps its grades until a super-admin reruns refinement for the whole run (`refineAuditRun()` with `force`). The rerun checks stored reviewer contradictions against the current snippet. Reopened findings still pass through the usual eligibility and evidence checks. A new reviewer call depends on key availability, the call cap and any applicable budget (see "Reviewer visibility" in `BUSINESS_RULES.md`).

### 5. Reconcile (`RECONCILING`) — comparative runs only

This phase runs only when `previousRunId` is set. `reconcileCrossRun()` (`src/lib/audit/lineage/reconcile.ts`) is idempotent on `reconciledAt`:

- **Re-verify.** It re-checks the previous run's visible, non-terminal findings on the current code with `rescanFindings` → **FIXED** or **STILL_PRESENT**.
- **A `RESOLVED` finding found again is copied `OPEN`.** When the re-check finds a previous `RESOLVED` finding still present, or the new audit reports it again, its copy in run N is `OPEN` and `CARRIED_OVER`. The new evidence wins over the earlier mark.
- **Hybrid match** by lineage key (`domain | normPath | normalizeTitle`, no line number): a deterministic pass first (`lineage/match.ts`), then a semantic LLM pass on the residual only (`lineage/match-semantic.ts`, through `sendQualityPrompt`, cached in Redis). `AUDIT_RECONCILE_MATCH_BUDGET_USD` bounds only the calls on the instance key; CLI and BYOK calls skip that budget.
- **The semantic match cache stays in one project.** The cache key holds the new finding's lineage key and `previousRunId` (`lineage/match-cache.ts`). A run belongs to one project, so a cached decision never serves another project.
- **Lineage tag** on every finding: `NEW | CARRIED_OVER | RESOLVED`.
- A re-emission that inherits a false-positive or accepted-risk mark stays visible for triage, with `markMovedFromId` pointing to the previous finding. The move requires an open destination and matching stored paths (or a matching category when both paths are absent).
- **Re-score** of the affected domains (`lineage/reconcile-scoring.ts`): counts visible `OPEN` and `RESOLVED` statuses. A resolved copy is `FIXED` and excluded. A carry-over keeps the highest effective severity in the group.

**Copy-forward model:** run N stays self-contained. Carried-over and resolved findings are copied into the matching-domain `AuditResult` of run N (original wording, `copy:` fingerprint derived from the destination result ID and `carriedFromFindingId`). `FindingLineage` tracks the issues per project.

**The baseline does not check the source.** `findComparativeBaseline()` picks the run by project and branch only. A source change (`PATCH /api/projects/{id}/source`) refuses another repository with `409 different_repo`: it compares the repository ids between two GitHub App sources when both ids are known, and the normalized URL or path in every other case, an App source with no stored id included. The guard cannot see two cases. A GitHub URL can point to another repository on a PAT source, or across a change between the App and a PAT; the baseline can then stay a run of the earlier repository. Other content at the same filesystem path is not detected either.

The worker then moves the run to `COMPLETED` and sends the completion email when the user's preferences allow it.

### 6. Progress in the UI (polling, no WebSocket)

- **The run page** (`src/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/page.tsx`) polls `GET /api/runs/{id}` every **5 s** while the status is neither `COMPLETED` nor `FAILED`.
- The response includes `status`, `results[]`, the refinement run, `comparisonSummary` and `costSummary`.
- **`costSummary`** is the **real** cost from `ApiUsage.costUsd` plus the "est → real" comparison against the stored estimate. BYOK runs show a notional cost recomputed for your key (not $0). `codex_cli` shows tokens and duration, no `$`.
- **Findings** come from `GET /api/runs/{id}/findings` and appear as they are found.
- The button text follows the phase (`statusLabel()` in `src/lib/audit/run-statuses.ts`): "Audit preparing…" → "Audit running…" → "Refining…" → "Reconciling…" → "Done".

---

## Status Diagram

```
USER → POST /api/projects/{id}/runs
   ├─ new/incomplete repo → PREPARING_CLONE → PREPARING_INDEX → PREPARING_PROMPTS ─┐
   │  (checklist mode)  … → PREPARING_CHECKLIST → AWAITING_CHECKLIST_APPROVAL ──────┤ (on approval)
   └─ everything ready ─────────────────────────────────────────────────→ PENDING ─┤
                                                                                     ↓
                                                                                  RUNNING
                                                                       (16 domains in 6 phases)
                                                                                     ↓
                                                                               PARSING (grades)
                                                                                     ↓
                                                            REFINING (format→evidence→reviewer→
                                                                  dedupe→visibility→scoring)
                                                                                     ↓
                                                                   previousRunId? ── no ──→ COMPLETED
                                                                                     │ yes
                                                                                RECONCILING
                                                                         (re-verify + match + merge)
                                                                                     ↓
                                                                                 COMPLETED
```

## Key Files

| Purpose | File | Symbol |
|---|---|---|
| UI button | `src/components/audit/run-button.tsx` | `RunButton` |
| Run trigger (project page) | `src/app/(dashboard)/projects/[projectSlug]/page.tsx` | `startAuditRun` |
| Pre-run estimate | `src/lib/usage/run-estimate.ts` | `computeRunEstimate` |
| API GET /runs/estimate | `src/app/api/projects/[id]/runs/estimate/route.ts` | `GET` |
| API POST /runs | `src/app/api/projects/[id]/runs/route.ts` | `POST` |
| Launch gate | `src/lib/audit/launch-gate.ts` | `resolveLaunchGate` |
| Start phase | `src/lib/audit/derive-phase.ts` | `derivePhase` |
| Enqueue | `src/lib/queue/enqueue-for-phase.ts` | `enqueueForPhase` |
| Audit worker | `src/lib/queue/audit-worker.ts` | — |
| Runner | `src/lib/audit/runner.ts` | `runAudit`, `runDomain`, `DEFAULT_AUDIT_PHASES` |
| Status transitions | `src/lib/audit/run-transitions.ts` | `transitionRun` |
| Refinement | `src/lib/audit/refinement/index.ts` | `refineAuditRun` |
| Rule order | `src/lib/audit/refinement/rules/registry.ts` | `RULE_PHASE_ORDER` |
| Reconcile | `src/lib/audit/lineage/reconcile.ts` | `reconcileCrossRun` |
| Heartbeat | `src/lib/audit/run-heartbeat.ts` | `withAuditRunHeartbeat`, `startAuditRunHeartbeat` |
| Watchdog | `src/lib/queue/watchdog-worker.ts` | `requeueForPhase` |
| Status labels | `src/lib/audit/run-statuses.ts` | `statusLabel` |
| Run page polling | `src/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/page.tsx` | `fetchRun` |
