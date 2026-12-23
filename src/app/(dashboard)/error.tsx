"use client";

import { useEffect } from "react";
import Link from "next/link";
import * as Sentry from "@sentry/nextjs";
import { Button } from "@/components/ui/button";

/**
 * Error boundary for the authenticated dashboard segment. Recovers via `reset()`
 * (re-renders the failed segment) and offers a way back to the dashboard.
 */
export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-6 px-6 text-center">
      <div className="max-w-md space-y-2">
        <h1 className="text-xl font-semibold tracking-tight">
          This page hit an error
        </h1>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Something went wrong loading this view. Try again — if it sticks
          around, head back to the dashboard and reopen it.
        </p>
      </div>
      <div className="flex items-center gap-3">
        <Button onClick={() => reset()}>Try again</Button>
        <Button variant="outline" asChild>
          <Link href="/dashboard">Back to dashboard</Link>
        </Button>
      </div>
    </div>
  );
}
