import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Correlation context carried through a single logical unit of work — a web
 * request on the server side, or an audit job on the worker side. The logger
 * reads this store (see `src/lib/logger.ts`) so `requestId`/`auditRunId` attach
 * to every log line without threading them through call signatures.
 *
 * The store does NOT cross the process boundary: Next.js `proxy.ts` and route
 * handlers run in separate async contexts, and the web→worker hop is a separate
 * process. The bridge is the `x-request-id` header (web) and the BullMQ job
 * payload's `requestId`/`auditRunId` fields (worker), which the worker reads to
 * re-establish this context at job start.
 */
export interface RequestContext {
  requestId?: string;
  auditRunId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Run `fn` with `ctx` as the ambient correlation context. */
export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** The current correlation context, or `undefined` outside any wrapped scope. */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** The current `requestId`, or `undefined` outside any wrapped scope. */
export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
