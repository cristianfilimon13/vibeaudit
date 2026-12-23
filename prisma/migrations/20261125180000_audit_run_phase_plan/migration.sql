-- The run page names the domain in progress from `currentPhase`. Until now it
-- read `currentPhase` against the project's stored phases and the active
-- prompts, and both can change while a run is in flight. The runner now writes
-- the phases it walks (AuditDomain[][], filtered to the domains it has a
-- prompt for) on the run, before the first phase. A run without a plan names
-- no domain in progress.
--
-- DOWN:
--   ALTER TABLE "audit_runs" DROP COLUMN "phasePlan";
ALTER TABLE "audit_runs" ADD COLUMN "phasePlan" JSONB;
