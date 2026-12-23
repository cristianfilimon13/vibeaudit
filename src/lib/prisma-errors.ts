/**
 * Recognize Prisma known-request errors by shape, never by class.
 *
 * `next dev` bundles a separate copy of the generated Prisma runtime for the API
 * routes and for the pages. `src/lib/prisma.ts` caches one PrismaClient on
 * globalThis, made by whichever bundle touches it first. A route then catches
 * errors whose class is another copy's, so
 * `error instanceof Prisma.PrismaClientKnownRequestError` is false and the error
 * falls through to a 500. Every copy sets the same `name` and `code`.
 */

const KNOWN_REQUEST_ERROR_NAME = "PrismaClientKnownRequestError";

export interface PrismaKnownError extends Error {
  code: string;
  meta?: Record<string, unknown>;
}

/**
 * True when `error` is a Prisma known-request error, from any copy of the
 * runtime. With `code`, the error must also carry that code (`"P2002"`, …).
 */
export function isPrismaKnownError(error: unknown, code?: string): error is PrismaKnownError {
  if (!(error instanceof Error) || error.name !== KNOWN_REQUEST_ERROR_NAME) return false;
  const actual: unknown = (error as { code?: unknown }).code;
  if (typeof actual !== "string") return false;
  return code === undefined || actual === code;
}

/**
 * The columns of a unique violation (P2002), unquoted: `["userId", "name"]`.
 * Three shapes carry them:
 * - the engine-based clients: `meta.target`;
 * - `@prisma/adapter-pg` before 7.10: `meta.driverAdapterError.cause.constraint.fields`,
 *   quoted as Postgres prints them (`"\"userId\""`);
 * - `@prisma/adapter-pg` 7.10 and later: only the index name, in
 *   `meta.driverAdapterError.cause.constraint.index`, and the table in `cause.table`.
 *   `uniqueIndexFields` reads the columns from that name.
 * Empty for any other error, or when the violation names no columns it can read.
 */
export function uniqueViolationFields(error: unknown): string[] {
  if (!isPrismaKnownError(error, "P2002") || !isRecord(error.meta)) return [];

  const target = error.meta.target;
  if (Array.isArray(target)) return target.map((field) => unquote(String(field)));
  if (typeof target === "string") return [unquote(target)];

  const adapterError = error.meta.driverAdapterError;
  const cause = isRecord(adapterError) ? adapterError.cause : undefined;
  const constraint = isRecord(cause) ? cause.constraint : undefined;
  if (!isRecord(constraint)) return [];
  if (Array.isArray(constraint.fields)) {
    return constraint.fields.map((field) => unquote(String(field)));
  }
  if (typeof constraint.index === "string" && isRecord(cause) && typeof cause.table === "string") {
    return uniqueIndexFields(cause.table, constraint.index);
  }
  return [];
}

/**
 * Unique indexes whose name does not spell their columns: the partial indexes the
 * migrations create in raw SQL. A new index of this kind needs a row here;
 * `tests/db/unique-index-fields.test.ts` checks every unique index in the schema.
 */
const NAMED_UNIQUE_INDEX_FIELDS: Readonly<Record<string, readonly string[]>> = {
  projects_live_user_name_key: ["userId", "name"],
  audit_results_live_run_prompt_key: ["auditRunId", "auditPromptId"],
  audit_runs_one_active_per_project: ["projectId"],
  checklist_versions_one_approved_per_project: ["projectId"],
  checklist_versions_one_draft_per_project: ["projectId"],
  findings_live_fingerprint_key: ["auditResultId", "source", "fingerprint"],
};

/**
 * The columns of the unique index `index` on `table`. Prisma names a unique
 * index `<table>_<column>_<column>_key`; the schema's column names have no
 * underscore, so the name splits on `_`. Empty when the name has another form.
 */
export function uniqueIndexFields(table: string, index: string): string[] {
  const named = NAMED_UNIQUE_INDEX_FIELDS[index];
  if (named) return [...named];
  const prefix = `${table}_`;
  const suffix = "_key";
  if (!index.startsWith(prefix) || !index.endsWith(suffix)) return [];
  const columns = index.slice(prefix.length, -suffix.length);
  return columns ? columns.split("_") : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function unquote(field: string): string {
  return field.replace(/^"(.*)"$/, "$1");
}
