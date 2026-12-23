-- DOWN:
--   ALTER TABLE "audit_results" DROP COLUMN "findingsCompleteAt";

ALTER TABLE "audit_results" ADD COLUMN "findingsCompleteAt" TIMESTAMP(3);

-- Compiled results are written in one transaction by persistCompiledDomain.
-- Refinement normally runs after runDomain writes both LLM and static findings.
-- A forced admin refinement rerun leaves the marker alone; refinedAt is used
-- as evidence of completeness only in this one-time legacy backfill.
-- A legacy reparse soft-deleted every finding of the result and re-created only
-- the LLM findings, without clearing refinedAt. A finding soft-deleted at another
-- instant than its result (live, or retired together on replace) means the result
-- lost findings after refinement, so refinedAt no longer proves it complete.
-- BACKFILL:BEGIN
UPDATE "audit_results"
SET "findingsCompleteAt" = COALESCE("refinedAt", "createdAt")
WHERE COALESCE("gradeRefined", "grade") IS NOT NULL
  AND ("mode" = 'COMPILED' OR "refinedAt" IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1 FROM "findings" f
    WHERE f."auditResultId" = "audit_results"."id"
      AND f."deletedAt" IS NOT NULL
      AND f."deletedAt" IS DISTINCT FROM "audit_results"."deletedAt"
  );
-- BACKFILL:END
