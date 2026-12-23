/**
 * Side-effect module: tags this process as the "worker" service for logging.
 *
 * MUST be imported before any module that transitively loads `@/lib/logger`,
 * because the logger reads `LOG_SERVICE` once at module-evaluation time into its
 * `defaultMeta.service`. ESM evaluates imports before the importing module's
 * body, so setting this in `worker.ts`'s body would be too late — hence a tiny
 * first-imported module. An explicit `LOG_SERVICE` in the environment wins.
 */
if (!process.env.LOG_SERVICE) {
  process.env.LOG_SERVICE = "worker";
}
