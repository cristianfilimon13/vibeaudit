-- A deleted project frees its name. DELETE /api/projects/[id] is a soft delete,
-- so the full unique index on ("userId", name) kept the name of every deleted
-- project taken, and re-adding the project under its old name failed.
-- The partial index keeps one live project per name per user. Prisma cannot
-- model the WHERE predicate, so the index lives only here (see the comment on
-- model Project in prisma/schema.prisma).
--
-- DOWN:
--   DROP INDEX "projects_live_user_name_key";
--   CREATE UNIQUE INDEX "projects_userId_name_key" ON "projects" ("userId", "name");
--   The CREATE fails while a deleted project and a live one of the same user
--   share a name. Rename one of them first.
DROP INDEX "projects_userId_name_key";

CREATE UNIQUE INDEX "projects_live_user_name_key" ON "projects" ("userId", "name") WHERE "deletedAt" IS NULL;
