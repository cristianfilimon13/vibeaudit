import { Client } from "pg";

// This lock is per run, separate from the project lock on the checkout.
// hashtext is 32-bit (~1/2³² collision chance per pair). A collision skips
// the second job. The watchdog can recover that run once it goes stale.
const AUDIT_RUN_LOCK_NAMESPACE = 15_001;

export interface AuditRunLockHandle {
  held: boolean;
  release(): Promise<void>;
}

export async function acquireRunLock(
  auditRunId: string
): Promise<AuditRunLockHandle> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL environment variable is required");
  }

  const client = new Client({ connectionString });
  await client.connect();

  try {
    const result = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked",
      [AUDIT_RUN_LOCK_NAMESPACE, auditRunId]
    );
    const locked = result.rows[0]?.locked === true;

    if (!locked) {
      await client.end();
      return {
        held: false,
        async release() {},
      };
    }

    let released = false;
    return {
      held: true,
      async release() {
        if (released) return;
        released = true;
        try {
          await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
            AUDIT_RUN_LOCK_NAMESPACE,
            auditRunId,
          ]);
        } finally {
          await client.end();
        }
      },
    };
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
}
