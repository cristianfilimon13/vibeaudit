import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import Database from "better-sqlite3";
import { getCloneBaseDir } from "@/lib/repo/base-dir";

export type CheckoutLock = { close(): void };

// SQLite's primary result code for contention with a different connection.
const SQLITE_BUSY = 5;

// PostgreSQL can release the session lock before Git and its descendants
// stop. Hold a second lock on the checkout volume until close or process
// exit. Never unlink the file: another process may have its inode open.
export async function reserveCheckout(projectId: string): Promise<CheckoutLock | null> {
  const dir = join(getCloneBaseDir(), ".locks");
  await mkdir(dir, { recursive: true });
  const path = join(dir, createHash("sha256").update(projectId).digest("hex"));

  // Both Docker images ship Node's SQLite, but omit the graph's native
  // addon. Older Node 22 installations can still use the local addon.
  const sqlite = process.getBuiltinModule?.("node:sqlite");
  const file = sqlite
    ? new sqlite.DatabaseSync(path, { timeout: 0 })
    : new Database(path, { timeout: 0 });
  try {
    file.exec("BEGIN IMMEDIATE");
    return file;
  } catch (error) {
    file.close();
    if (sqlite) {
      const cause = error as { code?: string; errcode?: number };
      if (cause.code === "ERR_SQLITE_ERROR" && cause.errcode === SQLITE_BUSY) return null;
    } else if (error instanceof Database.SqliteError && error.code === "SQLITE_BUSY") {
      return null;
    }
    throw error;
  }
}
