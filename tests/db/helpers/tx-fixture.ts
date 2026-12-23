import { Prisma, PrismaClient } from "@/generated/prisma";
import { dbClient } from "../setup";

class RollbackTransaction extends Error {
  constructor() {
    super("Rollback test transaction");
    this.name = "RollbackTransaction";
  }
}

export type TxClient = Prisma.TransactionClient;

export async function withTx<T>(
  fn: (txClient: TxClient) => Promise<T> | T,
  client: PrismaClient = dbClient,
): Promise<T> {
  let result: T | undefined;

  try {
    await client.$transaction(async (txClient) => {
      result = await fn(txClient);
      throw new RollbackTransaction();
    });
  } catch (error) {
    if (!(error instanceof RollbackTransaction)) {
      throw error;
    }
  }

  return result as T;
}

const USER_DATA_TABLES = [
  "api_usage",
  "findings",
  "finding_lineages",
  "static_analyzer_runs",
  "audit_refinement_runs",
  "audit_results",
  "graph_index_runs",
  "audit_runs",
  "project_prompt_configs",
  "accepted_risks",
  "project_ar_counters",
  "projects",
  "github_installations",
  "accounts",
  "sessions",
  "verification_tokens",
  "users",
  "webhook_deliveries",
  "audit_prompts",
  "app_settings",
] as const;

type TruncateClient = PrismaClient | TxClient;

export async function truncateAll(client: TruncateClient = dbClient): Promise<void> {
  const quotedTables = USER_DATA_TABLES.map((table) => `"${table}"`).join(", ");
  await client.$executeRawUnsafe(`TRUNCATE TABLE ${quotedTables} RESTART IDENTITY CASCADE`);
}
