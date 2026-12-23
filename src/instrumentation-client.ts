import * as Sentry from "@sentry/nextjs";

import { SENTRY_SHARED_OPTIONS } from "@/lib/sentry/options";

// Browser-side Sentry. Gated on the public DSN so an unset value is a clean
// no-op (no client error capture, no crash). Conservative trace sampling.
// Same options as the server: no credentials, no query strings.
if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    tracesSampleRate: 0.1,
    ...SENTRY_SHARED_OPTIONS,
  });
}
