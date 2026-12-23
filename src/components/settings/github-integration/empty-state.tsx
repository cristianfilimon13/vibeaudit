"use client";

import { ExternalLink, GitBranch } from "lucide-react";

import { Button } from "@/components/ui/button";

import { PatTokenForm } from "./pat-token-form";
import type { PatFormState } from "./types";

export function EmptyState({
  installUrl,
  showPatForm,
  onShowPatForm,
  patForm,
}: {
  /** `null` when the GitHub App is off: the PAT is then the only source. */
  installUrl: string | null;
  showPatForm: boolean;
  onShowPatForm: () => void;
  patForm: PatFormState;
}) {
  const patFormVisible = installUrl === null || showPatForm;

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border/70 bg-ink-50/60 p-4 dark:bg-ink-1000/40">
        <h3 className="text-sm font-semibold">Connect GitHub to audit your repos</h3>
        {installUrl ? (
          <>
            <p className="mt-1 text-sm leading-6 text-muted-foreground">
              Install the GitHub App to choose repos, list branches, and keep source
              health in sync without long-lived personal tokens.
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button asChild>
                <a href={installUrl}>
                  <GitBranch className="h-4 w-4" />
                  Install GitHub App
                  <ExternalLink className="h-4 w-4" />
                </a>
              </Button>
              <button
                type="button"
                className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                onClick={onShowPatForm}
              >
                Or use a personal access token (advanced)
              </button>
            </div>
          </>
        ) : (
          <p className="mt-1 text-sm leading-6 text-muted-foreground">
            Paste a personal access token to choose repos and list branches.
          </p>
        )}
      </div>

      {patFormVisible && (
        <div className="rounded-lg border border-border/70 p-4">
          <PatTokenForm {...patForm} />
        </div>
      )}
    </div>
  );
}
