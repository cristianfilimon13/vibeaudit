"use client";

import { useEffect } from "react";
import * as Sentry from "@sentry/nextjs";

/**
 * Root error boundary. This replaces the root layout entirely when a layout-level
 * render throws, so it must be a self-contained HTML document and cannot rely on
 * globals.css / shared components — hence the inline styles.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // No-op without SENTRY_DSN; in dev, React surfaces the error overlay.
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="en">
      <title>Error · VibeAudit</title>
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: "#0a0a0a",
          color: "#fafafa",
          fontFamily:
            "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
          padding: "1.5rem",
        }}
      >
        <main style={{ maxWidth: "28rem", textAlign: "center" }}>
          <h1 style={{ fontSize: "1.25rem", fontWeight: 600, margin: "0 0 0.5rem" }}>
            VibeAudit hit an error
          </h1>
          <p
            style={{
              fontSize: "0.875rem",
              lineHeight: 1.6,
              color: "#a1a1a1",
              margin: "0 0 1.5rem",
            }}
          >
            Reload the page. If the error comes back, check the server logs.
          </p>
          <button
            onClick={() => reset()}
            style={{
              cursor: "pointer",
              borderRadius: "0.375rem",
              border: "none",
              backgroundColor: "#fafafa",
              color: "#0a0a0a",
              fontSize: "0.875rem",
              fontWeight: 500,
              padding: "0.5rem 1rem",
            }}
          >
            Reload page
          </button>
        </main>
      </body>
    </html>
  );
}
