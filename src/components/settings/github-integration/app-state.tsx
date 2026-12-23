"use client";

import { ExternalLink, GitBranch, Info } from "lucide-react";

import { Button } from "@/components/ui/button";

import type { GithubInstallationView } from "./types";

// A list never read from GitHub is empty in the cache (every installation
// right after the upgrade), and an `added` webhook clears the sync time but
// keeps the old list. A count would read "0" or stay stale, so the cell says
// when the list loads instead: the repo picker of a new project reads it.
// With the App off no project can pick from it, so the cell says only that.
function repoSummary(installation: GithubInstallationView, appOn: boolean) {
  if (!installation.repositoriesSyncedAt) {
    return {
      count: null,
      note: appOn
        ? "Loads when you pick a repo for a project"
        : "Not loaded from GitHub",
    };
  }
  const { repositories } = installation;
  return {
    count: Array.isArray(repositories) ? repositories.length : 0,
    note: null,
  };
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

export function AppState({
  installations,
  installUrl,
}: {
  installations: GithubInstallationView[];
  /**
   * `null` when the GitHub App is off: the rows are then left over from an
   * earlier setup and no project can use them.
   */
  installUrl: string | null;
}) {
  return (
    <div className="space-y-4">
      {installUrl ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold">
              Connected as @{installations[0]?.accountLogin ?? "GitHub"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              GitHub App installations are ready for project source selection.
            </p>
          </div>
          <Button asChild size="sm">
            <a href={installUrl}>
              <GitBranch className="h-4 w-4" />
              Add another installation
            </a>
          </Button>
        </div>
      ) : (
        <div className="flex items-start gap-2 rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            GitHub App is off on this instance. These installations come from an
            earlier setup. New projects can&apos;t use them.
          </span>
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-border/70">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border/70 bg-ink-50/70 text-xs text-muted-foreground dark:bg-ink-1000/40">
            <tr>
              <th className="px-3 py-2 font-medium">Account</th>
              <th className="px-3 py-2 font-medium">Repos</th>
              <th className="px-3 py-2 font-medium">Installed</th>
              <th className="px-3 py-2 text-right font-medium">Manage</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {installations.map((installation) => {
              const repos = repoSummary(installation, installUrl !== null);
              return (
                <tr key={installation.id}>
                  <td className="px-3 py-2">
                    <span className="font-medium">@{installation.accountLogin}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {installation.accountType}
                    </span>
                  </td>
                  {repos.note ? (
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {repos.note}
                    </td>
                  ) : (
                    <td className="px-3 py-2 font-mono text-xs">{repos.count}</td>
                  )}
                  <td className="px-3 py-2 text-muted-foreground">
                    {formatDate(installation.createdAt)}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <a
                      href={`https://github.com/settings/installations/${installation.installationId}`}
                      className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 underline-offset-4 hover:underline dark:text-amber-400"
                    >
                      Manage on GitHub
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
