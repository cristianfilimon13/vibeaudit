-- DOWN:
--   DROP INDEX "accounts_userId_provider_key";
--   ALTER TABLE "projects" DROP COLUMN "disconnectReason";
--   DROP TYPE "ProjectDisconnectReason";
--   The DOWN does not reconnect the projects that the backfill disconnected, and
--   it does not restore the repository lists it emptied. Reconnecting a project
--   that ran on another user's installation would give it that user's repos again.

-- A user keeps one account row per sign-in provider. The unique index below
-- fails on duplicates with a bare constraint error, so this guard stops first
-- and names the fix.
-- GUARD:BEGIN
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "accounts" GROUP BY "userId", "provider" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'A user has more than one row in "accounts" for the same provider. Keep one row per user and provider, then run the migration again. See the upgrade notes in SELF-HOSTING.md (Upgrade notes > GitHub access by identity).';
  END IF;
END
$$;
-- GUARD:END

-- CreateEnum
CREATE TYPE "ProjectDisconnectReason" AS ENUM ('INSTALLATION_REMOVED', 'REPO_REMOVED', 'INSTALLATION_NOT_OWNED');

-- AlterTable
ALTER TABLE "projects" ADD COLUMN "disconnectReason" "ProjectDisconnectReason";

-- CreateIndex
CREATE UNIQUE INDEX "accounts_userId_provider_key" ON "accounts"("userId", "provider");

-- Three steps, in this order:
-- 1. Empty every cached repository list, soft-deleted rows included. The old
--    lists show every repo of the installation, not only the repos the owner's
--    GitHub account can see. The next read fills the list again from the
--    owner's own token.
-- 2. A project disconnected before this column existed gets the reason the
--    old code meant: the installation was removed.
-- 3. A live project that runs on another user's installation is disconnected
--    with INSTALLATION_NOT_OWNED, even when step 2 already gave it a reason.
--    An earlier disconnect time stays.
-- BACKFILL:BEGIN
UPDATE "github_installations"
SET "repositories" = '[]'::jsonb,
    "repositoriesSyncedAt" = NULL;

UPDATE "projects"
SET "disconnectReason" = 'INSTALLATION_REMOVED'
WHERE "disconnectedAt" IS NOT NULL;

UPDATE "projects" AS p
SET "disconnectedAt" = COALESCE(p."disconnectedAt", now()),
    "disconnectReason" = 'INSTALLATION_NOT_OWNED'
FROM "github_installations" AS i
WHERE i."id" = p."installationId"
  AND i."userId" <> p."userId"
  AND p."deletedAt" IS NULL;
-- BACKFILL:END
