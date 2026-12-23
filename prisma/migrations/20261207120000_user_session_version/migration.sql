-- DOWN:
--   Roll back the code only. Keep the "sessionVersion" column and its values:
--   the old code ignores the column and the extra JWT claims.
--   To remove the column anyway, note the highest version first:
--     SELECT max("sessionVersion") FROM "users";
--     ALTER TABLE "users" DROP COLUMN "sessionVersion";
--   A later re-creation must start every row above that value. At DEFAULT 0, a
--   session token revoked by an increment matches its row again and works:
--     ALTER TABLE "users" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
--     UPDATE "users" SET "sessionVersion" = <the noted value> + 1;
--   Do not rotate AUTH_SECRET to close the old sessions: it also keys the stored
--   OAuth tokens and the saved instance secrets, which then cannot be read.

-- The revocation counter of a user's sessions. Sign-in copies it into the
-- session JWT; a session whose copy differs from the row is closed at its next
-- check. Existing rows start at 0, with no backfill: a token issued before this
-- release has no copy, so it is closed at its first read.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
