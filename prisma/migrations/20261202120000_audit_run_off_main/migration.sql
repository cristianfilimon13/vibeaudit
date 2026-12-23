-- DOWN:
--   ALTER TABLE "audit_runs" DROP COLUMN "offMain";

-- AlterTable
ALTER TABLE "audit_runs" ADD COLUMN "offMain" BOOLEAN NOT NULL DEFAULT false;
