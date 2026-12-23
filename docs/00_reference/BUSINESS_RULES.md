# Business Rules

Canonical reference for rules that affect spend caps, engine routing, run launch, and admin-only surfaces. Keep this file aligned with `docs/00_reference/API.md`, `docs/00_reference/ENGINES.md`, and the invariant tests in `tests/unit/business-rules/`.

## Spend Cap Window

Source of truth: `src/lib/usage/enforce.ts`.

Project spend caps apply per fixed 30-day cycle. The first cycle starts at `Project.createdAt`, and each cycle lasts exactly 30 days. It is neither a calendar month nor a sliding window. The persisted column is still named `monthlyUsdCap` for migration stability; docs and UI call it the 30-day cap.

The cap counts the spend of one project: `assertWithinCap()` sums the `ApiUsage` rows of that `projectId` in the current cycle. There is no total per user or per instance. A new project starts at zero, in its own cycle.

Rules:

| Rule | Current behavior |
|------|------------------|
| Cycle start | Most recent 30-day boundary from `Project.createdAt` |
| Cycle end | Exactly 30 days after the current cycle start |
| Under cap | Launch continues |
| At cap | Launch continues; only `projected > effectiveCap` fails |
| Over cap | `POST /api/projects/{id}/runs` returns 402 `CAP_EXCEEDED` (from `assertWithinCap`) |
| Null cap | Project is uncapped; launch continues. An override has no effect: `computeEffectiveCap()` adds it only to a base cap |
| Active override | Adds `capOverrideUsd` to the base cap until `capOverrideExpiresAt`. Only a super-admin can set it (`POST /api/projects/{id}/usage/override`). A super-admin can set it on any project: the route does not check who owns the project. The route reads `isSuperAdmin` from the session. A session read checks the flag on the user row again when the cookie's last check is older than 5 minutes (`SESSION_REVALIDATE_MS`). A removed flag can still grant an override for up to 5 minutes. |

A possible 402-to-403 contract change is an open question (see `API.md`). This document describes current behavior.

**Unknown model.** A model that is not an OpenRouter model and is not in the pricing table (`MODEL_PRICING` in `src/lib/usage/pricing.ts`) gets the Claude Opus 4 rate (`FALLBACK_MODEL`), the highest rate in the table. For a model priced at or below that rate the fallback is fail-safe: the cost reads high, so the cap stops runs early, not late. A new model priced above it is undercounted until it is added to the table.

**Checklist compilation is not in the ledger.** `scripts/checklist/compile.ts` is an operator script. It runs without a user and writes no `ApiUsage` row, so its cost does not count toward any cap. `CHECKLIST_COMPILE_BUDGET_USD` is a soft pre-flight budget on the API engines with the instance key: it adds up the estimated cost of each model call, not the real cost, so the real spend can pass it. The judge of a checklist run writes no `ApiUsage` row either. No app path starts a checklist run yet; the change that starts one adds a usage kind for the judge and records its cost.

## BYOK Credential Matrix

Source of truth: `src/lib/audit/engine-helpers.ts`, `src/lib/audit/launch-gate.ts`, and `src/lib/audit/anthropic-key.ts`.

BYOK means "Bring Your Own Key": the user supplies an Anthropic API key. BYOK is only relevant for the Anthropic API-key engines. CLI engines run on the account the local CLI is logged in to and do not need an API key in the app. OpenRouter always uses the instance `OPENROUTER_API_KEY`.

| Engine | Engine group | `useByok=false` credential path | `useByok=true` credential path |
|--------|--------------|----------------------------------|---------------------------------|
| `claude_sdk` | Anthropic API-key engine | Instance Anthropic key | User BYOK Anthropic key |
| `claude_api` | Anthropic API-key engine | Instance Anthropic key | User BYOK Anthropic key |
| `claude_cli` | CLI engine | Claude CLI login | Claude CLI login |
| `codex_cli` | CLI engine | Codex CLI login | Codex CLI login |
| `openrouter` | Instance-key engine | Instance OpenRouter key | Instance OpenRouter key |

Launch-time gates, all in `resolveLaunchGate()`:

| Case | Gate |
|------|------|
| Anthropic engine + instance key | Resolve backend, then `assertWithinCap()` if an estimate is supplied → 402 `CAP_EXCEEDED` when over |
| Anthropic engine + BYOK | `checkByokKeyPreflight()`: 400 when no key is saved, 403 when the saved key is marked invalid. No cap check |
| OpenRouter | Resolve backend (fails without `OPENROUTER_API_KEY`, except on a `useByok` project: the gate passes and the missing key fails the first LLM call), then `assertWithinCap()` if an estimate is supplied |
| CLI engine | Resolve backend; no API-key check and no cap check |

## CLI Cap Exemption

Source of truth: `src/lib/audit/launch-gate.ts`, `src/lib/audit/quality-llm.ts`, `src/lib/audit/rescan.ts`, and `src/lib/audit/refinement/reviewer/client.ts`.

CLI audits (`claude_cli`, `codex_cli`) do not consume the instance key's budget. They run through local CLI subprocesses on the account the CLI is logged in to, and their launch is never cap-checked. The same exemption applies to quality prompts routed by `sendQualityPrompt`: CLI responses set `viaCli: true`, and the reviewer and semantic matcher record zero cost for them.

Usage rows for CLI audit calls (`runDomain` in `src/lib/audit/runner.ts`): both CLI engines record `costUsd: 0` and their real tokens. `assertWithinCap()` sums every `ApiUsage.costUsd` row of the project in the current cycle, so CLI use never counts toward the spend that a later instance-key launch is checked against. `claude_cli` keeps the cost the CLI reports (`total_cost_usd`, what the call would cost on the API) in `metadata.equivalentCostUsd`, as information; no reader sums it. The run estimate on a CLI engine is tokens only.

Invariant: cap checks run only when `isPlatformBilledEngine(engine)` is true (`claude_sdk`, `claude_api`, `openrouter`), the key source is the instance key, and the caller supplies an estimated cost.

## Admin Privilege Model

Source of truth: `src/lib/auth.config.ts`, `src/lib/auth.ts`, `src/lib/auth/session-revalidation.ts`, and admin route handlers under `src/app/api/admin/`.

A changed admin flag applies in at most 5 minutes, with no new sign-in. The session re-reads `role` and `isSuperAdmin` from the user row when its last check is older than `SESSION_REVALIDATE_MS` (`src/lib/auth/session-constants.ts`). This also applies to a removed flag.

Two admin signals currently exist:

| Signal | Used for |
|--------|----------|
| `User.role === "ADMIN"` | General admin prompt management, worker-health |
| `User.isSuperAdmin === true` | Higher-risk operational controls: audit engine changes, audit-run telemetry/refinement reruns, graph skip, cap overrides, hidden finding visibility |

Routes that write project prompt configs require `role = ADMIN` on the server.

Current HTTP behavior:

| Request state | Response |
|---------------|----------|
| No authenticated session | 401 `{ error: "Unauthorized" }` |
| Authenticated but missing required admin/super-admin privilege | 403 `{ error: "Admin access required" }` or `{ error: "Super-admin required" }` |

## Reviewer visibility

Source of truth: `src/lib/audit/refinement/reviewer/client.ts` and `src/lib/audit/refinement/rules/reviewer/review-findings.ts`.

A finding is hidden when the deterministic rules find weak evidence and the reviewer does not verify it, or when the reviewer cites the code that contradicts it.

The reviewer is an LLM that reads text from the audited repository. That text can steer it, so a verdict alone hides nothing. A `VERIFIED` or `CONTRADICTED` verdict counts only when its citation matches the source text in the supplied snippet. The check ignores whitespace differences and excludes the truncation notice. Without a matching citation the verdict is `UNCERTAIN` and scoring uses the finding's original severity.

| Reviewer verdict | Finding with no quality status | `WEAK_EVIDENCE` finding |
|------------------|--------------------------------|-------------------------|
| `VERIFIED`, with a citation | Visible | Visible |
| `CONTRADICTED`, with a citation | Hidden | Hidden |
| `UNCERTAIN`, or no verdict | Visible | Hidden |

The deterministic rules keep their own effect. A finding they contradict on disk (for example, a cited file that does not exist) and a cross-domain duplicate are hidden without a verdict.

A run that an older rule refined keeps its findings and its grades. Only a super-admin refinement rerun of the whole run applies the current rule to stored reviewer decisions.

- A stored reviewer contradiction keeps a finding hidden without a new call only if the citation still matches the snippet.
- Reopened findings go through the usual eligibility and evidence checks. A new call also requires an available key when applicable, room under the call cap and enough budget for calls on the instance key.
- A reason from the deterministic rules and a duplicate keep their effect.
- The grades follow the findings that are visible after the rerun.

A single-domain re-audit does not open old decisions.

## Invariant Tests

The executable guardrails live in:

| Test | Covers |
|------|--------|
| `tests/unit/business-rules/cap-window.test.ts` | 30-day cap cycle and under/at/over cap boundaries |
| `tests/unit/business-rules/byok-matrix.test.ts` | Engine-to-credential routing matrix |
| `tests/unit/business-rules/cli-cap-exemption.test.ts` | CLI engines bypass the cap checks at launch |
