# ADR-35 — LLM answer caches are scoped to the project

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

Two caches keep model answers. The reviewer cache in Redis (30 days) used the key `sha256(fingerprint : snippetHash : PROMPT_VERSION : model)`. A static-analyzer fingerprint has no project part, so the same rule on the same snippet in two projects gave the same key. A verdict, and its decision to hide the finding, moved from one project to another, also between two users. The checklist cache (`JudgedAnswer.cacheKey`) used content hashes, the model, the prompt version and the vote kind. It had no project, and it left out fields that the prompt shows: the check key, the criterion, the file path and the line number.

## Decision

- Every cache of model answers has `projectId` in its key.
- The key covers every input that the prompt renders.
- Reviewer: `sha256(projectId : fingerprint : snippetHash : PROMPT_VERSION : model)`.
- Checklist judge: the parts of today, plus `projectId` and a hash of the rendered header (check key, criterion, file path, line number).
- No migration. Old Redis keys are not found and expire. Old `JudgedAnswer` rows are not found.

## Consequences

- An answer for one project never serves another project.
- Two projects of the same code pay for the same review twice.
- The first refinement after the release reviews again, inside `AUDIT_REFINEMENT_REVIEWER_BUDGET_USD`.
- A new cache of model answers must follow the same rule.

## Detail

The reviewer cache: the "Audit refinement pipeline" section of `CLAUDE.md`. The code: `src/lib/audit/refinement/reviewer/cache.ts` and `src/lib/checklist/judge/cache.ts`.
