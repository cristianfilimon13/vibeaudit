"use client";

import { useEffect, useId, useState } from "react";
import { ExternalLink, GitBranch, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";

export interface InstallationChoice {
  id: string;
  installationId: string;
  accountLogin: string;
  accountType: string;
  repositories: unknown[];
  /** When the repo list was last read from GitHub; null when it never was. */
  repositoriesSyncedAt: string | null;
}

// A list never read from GitHub is empty in the cache, so its count would
// read "0 repos" (every installation right after an upgrade). The list loads
// when the installation is opened; the row says that instead.
function repoSummary(installation: InstallationChoice) {
  return installation.repositoriesSyncedAt === null
    ? "repo list loads when you open it"
    : `${installation.repositories?.length ?? 0} repos`;
}

export function InstallationPicker({
  installUrl,
  onPick,
}: {
  /**
   * The GitHub page that installs the App; GitHub sends the user back to the
   * caller. `null` when the caller has no install target: no link then.
   */
  installUrl: string | null;
  onPick: (installation: InstallationChoice) => void;
}) {
  const [installations, setInstallations] = useState<InstallationChoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  useEffect(() => {
    let active = true;
    async function loadInstallations() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch("/api/integrations/github/installations");
        const data = (await res.json().catch(() => ({}))) as {
          installations?: InstallationChoice[];
          error?: string;
        };
        if (!active) return;
        if (!res.ok) {
          setError(data.error || "Could not load GitHub installations");
          return;
        }
        setInstallations(data.installations ?? []);
      } catch {
        if (active) setError("Could not load GitHub installations");
      } finally {
        if (active) setLoading(false);
      }
    }
    void loadInstallations();
    return () => {
      active = false;
    };
  }, []);

  if (error) {
    return (
      <FormAlert id={errorId} className="rounded-[12px] p-5">
        {error}
      </FormAlert>
    );
  }

  if (loading || installations.length === 0) {
    return (
      <div className="rounded-[12px] border bg-card p-5 text-sm text-muted-foreground">
        {/* Stays mounted: a region that mounts with its text is not announced. */}
        <div role="status">
          {loading ? (
            <p>
              <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
              Loading installations...
            </p>
          ) : (
            <p>No GitHub App installations yet. Install the App, then return here.</p>
          )}
        </div>
        {!loading && installUrl && (
          <Button asChild className="mt-4">
            <a href={installUrl}>
              <GitBranch className="h-4 w-4" />
              Install GitHub App
              <ExternalLink className="h-4 w-4" />
            </a>
          </Button>
        )}
      </div>
    );
  }

  return (
    <section className="grid gap-3">
      {installations.map((installation) => (
        <button
          key={installation.id}
          type="button"
          onClick={() => onPick(installation)}
          className="flex items-center justify-between gap-4 rounded-[12px] border bg-card p-4 text-left transition-colors hover:border-amber-500/60"
        >
          <span>
            <span className="block text-sm font-semibold">
              @{installation.accountLogin}
            </span>
            <span className="mt-1 block text-xs text-muted-foreground">
              {installation.accountType} - {repoSummary(installation)}
            </span>
          </span>
          <Button size="sm" asChild>
            <span>Use installation</span>
          </Button>
        </button>
      ))}
    </section>
  );
}
