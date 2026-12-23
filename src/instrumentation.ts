import * as Sentry from "@sentry/nextjs";

import { SENTRY_SHARED_OPTIONS } from "@/lib/sentry/options";

export async function register() {
  if (process.env.NODE_ENV !== "test") {
    const { validateEnv } = await import("@/lib/env");
    validateEnv();
  }

  // API routes spawn the audit CLIs, each in its own process group: Ctrl+C or
  // a closed terminal must kill them before the server goes (see
  // killCliGroupsOnSignals). The edge runtime spawns no process.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { killCliGroupsOnSignals } = await import("@/lib/audit/cli-process");
    killCliGroupsOnSignals();
  }

  // Gated on SENTRY_DSN: unset → no-op (the vars are genuinely optional config,
  // not a dead masquerade). Conservative trace sampling; full error capture,
  // without credentials or query strings (SENTRY_SHARED_OPTIONS).
  if (process.env.SENTRY_DSN) {
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      tracesSampleRate: 0.1,
      ...SENTRY_SHARED_OPTIONS,
    });
  }
}

// Captures errors thrown in Server Components, route handlers, and the proxy.
export const onRequestError = Sentry.captureRequestError;
