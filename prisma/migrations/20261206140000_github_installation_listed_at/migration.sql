-- DOWN:
--   ALTER TABLE "github_installations" DROP COLUMN "listedAt";

-- The start of the newest owner sync whose GitHub read listed the installation.
-- The sync's drift check compares its own read start with this value, not with
-- "updatedAt": a webhook that writes the row during the read moves "updatedAt",
-- and the row then escaped the drift. Existing rows start at NULL: no sync has
-- listed them since this column exists, so the next sync that does not list
-- them removes them, as before.

-- AlterTable
ALTER TABLE "github_installations" ADD COLUMN "listedAt" TIMESTAMP(3);
