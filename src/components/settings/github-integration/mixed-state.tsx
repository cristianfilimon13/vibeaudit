"use client";

import { AppState } from "./app-state";
import { PatState } from "./pat-state";
import { PatTokenForm } from "./pat-token-form";
import type {
  GithubInstallationView,
  PatActions,
  PatFormState,
  TokenStatus,
} from "./types";

export function MixedState({
  installations,
  tokenStatus,
  installUrl,
  patActions,
  patForm,
}: {
  installations: GithubInstallationView[];
  /** `null` when no PAT is saved: the box then shows the PAT form. */
  tokenStatus: TokenStatus | null;
  /** `null` when the GitHub App is off: the PAT is then the only source. */
  installUrl: string | null;
  patActions: PatActions;
  patForm: PatFormState;
}) {
  return (
    <div className="space-y-5">
      <AppState installations={installations} installUrl={installUrl} />
      <div className="rounded-lg border border-border/70 p-4">
        {tokenStatus ? (
          <>
            <div className="mb-3">
              <p className="text-sm font-semibold">Personal access token</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {installUrl
                  ? "Kept for projects that still use the advanced PAT source."
                  : "Projects read your repos through this token."}
              </p>
            </div>
            <PatState
              status={tokenStatus}
              installUrl={installUrl}
              actions={patActions}
              advanced={installUrl !== null}
            />
          </>
        ) : (
          <PatTokenForm {...patForm} />
        )}
      </div>
    </div>
  );
}
