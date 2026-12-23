# Migration Conventions

> **Scope:** Every new Prisma migration. **Not retroactive**: older migrations
> are left as-is; this convention applies going forward.

## The rule

Every new migration must ship one of the following, written as a SQL comment at
the **top of the migration file** (`prisma/migrations/<timestamp>_<name>/migration.sql`):

1. **A documented reverse** — the SQL that undoes the migration, under a
   `-- DOWN:` header. Enough to roll back by hand (Prisma has no built-in
   down-migrations; this is the rollback runbook for an operator).
2. **An explicit forward-only note** — `-- FORWARD-ONLY: <reason>` when the change
   is irreversible by design (data destruction, crypto re-keying, erasure).
   State *why* it can't be reversed so a future reader doesn't go looking for a
   down path that can't exist.

A migration with neither is incomplete. This is checked in code review.

## Why

Silent drift and unrecoverable schema changes cost more than the few minutes it
takes to write the reverse. A documented rollback is
the difference between a 5-minute recovery and a restore-from-backup incident.

## Template — reversible migration

```sql
-- DOWN:
--   ALTER TABLE "projects" DROP COLUMN "newColumn";
--   DROP INDEX "projects_newColumn_idx";

ALTER TABLE "projects" ADD COLUMN "newColumn" TEXT;
CREATE INDEX "projects_newColumn_idx" ON "projects"("newColumn");
```

## Template — forward-only migration

```sql
-- FORWARD-ONLY: drops the cleartext `legacyToken` column after its values
--   were re-encrypted. The plaintext is intentionally destroyed and has no
--   recovery copy — there is nothing to roll back to.

ALTER TABLE "accounts" DROP COLUMN "legacyToken";
```

## Examples of inherently forward-only changes

- **OAuth token re-keying** — `src/lib/crypto/oauth-token-encryption.ts` encrypts
  stored OAuth tokens with a `v2:` key derived (HKDF) from `AUTH_SECRET`.
  Re-encrypting rows to a new key destroys the old form. Any script or migration
  that does this is one-shot and irreversible, and must say so.
- **Hard erasure of personal data** — a change that hard-deletes rows with no
  soft-delete safety net is irreversible by design. It is mitigated by an operator
  runbook, not by a rollback.
- **`AUTH_SECRET` rotation** — not a migration, but the same hazard: rotating it
  invalidates every `v2:` OAuth token and forces every user to sign in again.
  Back up the secret together with the database.

## Checklist for migration authors

- [ ] Migration file opens with `-- DOWN:` **or** `-- FORWARD-ONLY: <reason>`.
- [ ] If reversible, the DOWN SQL has been mentally (or actually) run against a
      scratch DB to confirm it undoes the change.
- [ ] Destructive changes (DROP COLUMN/TABLE, data deletion) are called out as
      forward-only with the reason the data can't be recovered.
- [ ] Any irreversible data transform (crypto re-key, anonymization, erasure)
      links to the runbook that covers its operational hazard.
