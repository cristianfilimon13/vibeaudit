import { createRequire } from "node:module";

// The generated client loads its error classes from @prisma/client-runtime-utils.
// Resolve that package the way the generated runtime does. A string path, not a
// URL: the jsdom test environment replaces the global URL class.
const requireFromRuntime = createRequire(
  createRequire(import.meta.url).resolve("../../src/generated/prisma/runtime/client.js"),
);

type KnownRequestErrorClass = new (
  message: string,
  options: { code: string; clientVersion: string; meta?: Record<string, unknown> },
) => Error & { code: string; meta?: Record<string, unknown> };

/**
 * A PrismaClientKnownRequestError built from a second copy of the Prisma runtime.
 *
 * `next dev` bundles one copy of the runtime for the API routes and one for the
 * pages. `src/lib/prisma.ts` caches one PrismaClient on globalThis, made by the
 * bundle that touches it first. When a page made it, a route catches errors whose
 * class is not its own `Prisma.PrismaClientKnownRequestError`.
 */
export function foreignKnownRequestError(
  code: string,
  meta?: Record<string, unknown>,
): Error & { code: string; meta?: Record<string, unknown> } {
  const utilsPath = requireFromRuntime.resolve("@prisma/client-runtime-utils");
  const cached = requireFromRuntime.cache[utilsPath];
  delete requireFromRuntime.cache[utilsPath];
  try {
    const { PrismaClientKnownRequestError } = requireFromRuntime(
      "@prisma/client-runtime-utils",
    ) as { PrismaClientKnownRequestError: KnownRequestErrorClass };
    return new PrismaClientKnownRequestError(`Foreign ${code}`, {
      code,
      clientVersion: "test",
      meta,
    });
  } finally {
    if (cached) requireFromRuntime.cache[utilsPath] = cached;
    else delete requireFromRuntime.cache[utilsPath];
  }
}

/**
 * The `meta` that `@prisma/adapter-pg` before 7.10 put on a unique violation
 * (P2002). It has no `target`. The columns sit in the adapter cause, quoted as Postgres prints them
 * (`"\"userId\""`, `name`). Shape copied from a real P2002 on `vibeaudit_test`.
 */
export function adapterUniqueViolationMeta(
  modelName: string,
  constraint: string,
  fields: string[],
): Record<string, unknown> {
  return {
    modelName,
    driverAdapterError: {
      name: "DriverAdapterError",
      cause: {
        originalCode: "23505",
        originalMessage: `duplicate key value violates unique constraint "${constraint}"`,
        kind: "UniqueConstraintViolation",
        constraint: { fields },
      },
    },
  };
}

/**
 * The `meta` that `@prisma/adapter-pg` 7.10 puts on a unique violation (P2002).
 * It names the index and the table, not the columns. Shape copied from a real
 * P2002 on `vibeaudit_test`.
 */
export function adapterUniqueIndexViolationMeta(
  modelName: string,
  table: string,
  index: string,
): Record<string, unknown> {
  return {
    modelName,
    driverAdapterError: {
      name: "DriverAdapterError",
      cause: {
        originalCode: "23505",
        originalMessage: `duplicate key value violates unique constraint "${index}"`,
        kind: "UniqueConstraintViolation",
        constraint: { index },
        table,
      },
    },
  };
}
