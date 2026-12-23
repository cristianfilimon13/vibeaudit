-- FORWARD-ONLY: drops "projects"."autoStartError". No code writes the column:
--   the auto-start pre-flight in POST /api/projects answers with an HTTP error
--   before the project row exists, and a worker failure goes to
--   "audit_runs"."failedPhase". There is no value to recover. The empty column
--   comes back with:
--   ALTER TABLE "projects" ADD COLUMN "autoStartError" VARCHAR(40);
ALTER TABLE "projects" DROP COLUMN "autoStartError";
