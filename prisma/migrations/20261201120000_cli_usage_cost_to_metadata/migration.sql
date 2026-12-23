-- DOWN:
--   UPDATE "api_usage"
--   SET "costUsd" = ("metadata"->>'equivalentCostUsd')::numeric,
--       "metadata" = NULLIF("metadata" - 'equivalentCostUsd', '{}'::jsonb)
--   WHERE "metadata" ? 'equivalentCostUsd';
--   (This also reverses the rows the fixed runner wrote after this migration.)

-- A claude_cli audit call runs on the subscription, which bills no per-call
-- amount. The runner used to write the CLI's total_cost_usd (what the call would
-- cost on the API) into "costUsd". The 30-day cap and the budget card sum that
-- column, so the subscription use read as spend on the instance key.
-- The runner now writes 0 and keeps the figure in "metadata"."equivalentCostUsd".
-- This backfill does the same for the rows written before the fix. Only AUDIT
-- rows: every other claude_cli writer already recorded 0. Tokens stay as they are.
-- The ledger has no engine column, and the run's engine proves only part of it:
-- a single-domain re-audit reuses the latest COMPLETED run, runs on the
-- instance's current engine and leaves "audit_runs"."engine" as it was. Every
-- COMPLETED run is refined before a re-audit can reach it, so a row is a CLI call
-- when:
--   - its run is claude_cli and has no refinement row yet, or the row is older
--     than that row (the full run wrote it), or
--   - its model is 'cli' (the CLI client writes it when the CLI names no model).
-- A later re-audit row on a claude_cli run may be an API call, so it stays as it
-- is. A CLI re-audit that named its model also stays: real API charges matter
-- more than a complete cleanup, and an operator can raise the cap.
-- In a SET list every expression reads the old row, so the metadata gets the old cost.
-- BACKFILL:BEGIN
UPDATE "api_usage" AS u
SET "metadata" = COALESCE(u."metadata", '{}'::jsonb)
      || jsonb_build_object('equivalentCostUsd', u."costUsd"),
    "costUsd" = 0
FROM "audit_runs" AS r
LEFT JOIN "audit_refinement_runs" AS rr ON rr."auditRunId" = r."id"
WHERE u."auditRunId" = r."id"
  AND u."kind" = 'AUDIT'
  AND u."costUsd" <> 0
  AND (
    u."model" = 'cli'
    OR (
      r."engine" = 'claude_cli'
      AND (rr."createdAt" IS NULL OR u."createdAt" < rr."createdAt")
    )
  );
-- BACKFILL:END
