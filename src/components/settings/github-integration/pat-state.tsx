"use client";

import { ExternalLink, Loader2, Plug, Trash2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import type { PatActions, TokenStatus } from "./types";

export function PatState({
  status,
  installUrl,
  actions,
  advanced = false,
}: {
  status: TokenStatus;
  /** `null` when the GitHub App is off: there is nothing to upgrade to. */
  installUrl: string | null;
  actions: PatActions;
  advanced?: boolean;
}) {
  // The token route skips the GitHub check past a per-minute limit. The token
  // is still saved; only the account name is missing, so this is no warning.
  const notChecked = status.checked === false;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {status.login ? (
          <Badge variant="outline" className="border-green-300 text-green-700 dark:text-green-400">
            Connected as @{status.login}
          </Badge>
        ) : notChecked ? (
          <Badge variant="outline" className="border-border text-muted-foreground">
            Saved
          </Badge>
        ) : (
          <Badge variant="outline" className="border-amber-300 text-amber-700 dark:text-amber-300">
            {status.error ?? "Not verified"}
          </Badge>
        )}
        {advanced && (
          <Badge variant="outline" className="border-border text-muted-foreground">
            Advanced
          </Badge>
        )}
        {status.masked && (
          <code className="rounded bg-muted px-2 py-1 text-xs">
            {status.masked}
          </code>
        )}
      </div>
      {notChecked && (
        <p className="text-xs text-muted-foreground">
          Not checked with GitHub right now: too many checks in the last minute.
          Refresh in a minute.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={actions.onTest}
          disabled={actions.testing}
        >
          {actions.testing ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Plug className="mr-2 h-4 w-4" />
          )}
          Test connection
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={actions.onRemove}
          disabled={actions.removing}
        >
          {actions.removing ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Trash2 className="mr-2 h-4 w-4" />
          )}
          Remove token
        </Button>
        {installUrl && (
          <Button asChild size="sm">
            <a href={installUrl}>
              Upgrade to GitHub App
              <ExternalLink className="h-4 w-4" />
            </a>
          </Button>
        )}
      </div>
    </div>
  );
}
