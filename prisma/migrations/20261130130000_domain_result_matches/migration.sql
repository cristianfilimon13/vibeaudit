-- DOWN:
--   ALTER TABLE "findings" DROP COLUMN "markMovedFromId";
--   DROP TABLE "domain_result_matches";
--   DROP TYPE "DomainMatchTrigger";
--   DROP TYPE "DomainMatchStatus";

CREATE TYPE "DomainMatchStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');
CREATE TYPE "DomainMatchTrigger" AS ENUM ('REAUDIT', 'ON_DEMAND');

CREATE TABLE "domain_result_matches" (
    "id" TEXT NOT NULL,
    "auditRunId" TEXT NOT NULL,
    "newerResultId" TEXT NOT NULL,
    "olderResultId" TEXT NOT NULL,
    "trigger" "DomainMatchTrigger" NOT NULL,
    "status" "DomainMatchStatus" NOT NULL DEFAULT 'PENDING',
    "pairs" JSONB,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "engine" TEXT,
    "model" TEXT,
    "promptVersion" TEXT NOT NULL,
    "inputsHash" TEXT NOT NULL,
    "matchedAt" TIMESTAMP(3),
    "marksMovedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "domain_result_matches_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "domain_result_matches_auditRunId_fkey"
        FOREIGN KEY ("auditRunId") REFERENCES "audit_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "domain_result_matches_newerResultId_fkey"
        FOREIGN KEY ("newerResultId") REFERENCES "audit_results"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "domain_result_matches_olderResultId_fkey"
        FOREIGN KEY ("olderResultId") REFERENCES "audit_results"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "domain_result_matches_newerResultId_olderResultId_key"
    ON "domain_result_matches"("newerResultId", "olderResultId");
CREATE INDEX "domain_result_matches_auditRunId_idx" ON "domain_result_matches"("auditRunId");
CREATE INDEX "domain_result_matches_olderResultId_idx" ON "domain_result_matches"("olderResultId");

ALTER TABLE "findings" ADD COLUMN "markMovedFromId" TEXT;
ALTER TABLE "findings" ADD CONSTRAINT "findings_markMovedFromId_fkey"
    FOREIGN KEY ("markMovedFromId") REFERENCES "findings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
