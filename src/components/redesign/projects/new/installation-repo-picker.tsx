"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { signIn } from "next-auth/react";
import { Loader2, Search } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";
import { Input } from "@/components/ui/input";
import { RepoListRow } from "@/components/redesign/wizard/repo-list-row";
import {
  type GithubAccessErrorAction,
  githubAccessErrorAction,
  githubAccessErrorMessage,
} from "@/lib/github/access-error-copy";
import type { PickedRepo } from "./repo-picker";
import type { InstallationChoice } from "./installation-picker";

interface InstallationRepo {
  id: string;
  nameWithOwner: string;
  defaultBranch: string;
  private: boolean;
}

interface BranchResult {
  name: string;
}

// The GitHub sign-in of Connected accounts. It comes back to this page.
function connectGithub() {
  signIn("github", {
    callbackUrl: typeof window === "undefined" ? "/projects/new" : window.location.href,
  });
}

export function InstallationRepoPicker({
  installation,
  onPick,
}: {
  installation: InstallationChoice;
  onPick: (repo: PickedRepo) => void;
}) {
  const [repos, setRepos] = useState<InstallationRepo[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The GitHub sign-in that fixes the list refusal, when one does.
  const [errorAction, setErrorAction] = useState<GithubAccessErrorAction | null>(null);
  const [loadingRepoId, setLoadingRepoId] = useState<string | null>(null);
  // The list load error replaces the list. The branch error does not: the user
  // keeps the list and can pick again, so it sits above the list instead.
  const [branchError, setBranchError] = useState<string | null>(null);
  const errorId = useId();
  const branchErrorId = useId();

  useEffect(() => {
    let active = true;
    async function loadRepos() {
      setLoading(true);
      setError(null);
      setErrorAction(null);
      try {
        const res = await fetch(
          `/api/integrations/github/installations/${installation.id}/repositories`
        );
        const data = (await res.json().catch(() => ({}))) as {
          repositories?: InstallationRepo[];
          error?: string;
        };
        if (!active) return;
        if (!res.ok) {
          // The list is read with the user's own GitHub token. A refusal of
          // that token is a code; it becomes a sentence and, when a GitHub
          // sign-in fixes it, a Connect / Reconnect button. No project and no
          // audit exist here yet, so the sentence is about the list.
          setError(
            githubAccessErrorMessage(data.error, { context: "repo_list" }) ??
              (data.error || "Could not load repositories")
          );
          setErrorAction(githubAccessErrorAction(data.error, { context: "repo_list" }));
          return;
        }
        setRepos(data.repositories ?? []);
      } catch {
        if (active) setError("Could not load repositories");
      } finally {
        if (active) setLoading(false);
      }
    }
    void loadRepos();
    return () => {
      active = false;
    };
  }, [installation.id]);

  const visibleRepos = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return repos;
    return repos.filter((repo) =>
      repo.nameWithOwner.toLowerCase().includes(needle)
    );
  }, [query, repos]);

  function showBranchError(message: string) {
    setBranchError(message);
    toast.error(message);
  }

  async function pickRepo(repo: InstallationRepo) {
    setLoadingRepoId(repo.id);
    setBranchError(null);
    try {
      let res: Response;
      try {
        res = await fetch(
          `/api/integrations/github/installations/${installation.id}/branches?repoFullName=${encodeURIComponent(repo.nameWithOwner)}`
        );
      } catch {
        showBranchError("Could not load branches");
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        branches?: BranchResult[];
        error?: string;
      };
      if (!res.ok) {
        showBranchError(data.error || "Could not load branches");
        return;
      }
      const branchNames = (data.branches ?? []).map((branch) => branch.name);
      const [owner, repoName] = repo.nameWithOwner.split("/");
      // Branch list comes back sorted by commit recency from the API; the
      // repository's actual default branch lives in the installation cache.
      // Picking branchNames[0] here would silently swap users onto whichever
      // feature branch had the latest push.
      onPick({
        name: repoName ?? repo.nameWithOwner,
        nameWithOwner: repo.nameWithOwner,
        repoPath: `https://github.com/${owner}/${repoName ?? ""}`,
        defaultBranch: repo.defaultBranch,
        branchOptions: branchNames.length > 0 ? branchNames : [repo.defaultBranch],
        language: null,
        sizeKb: 0,
        updatedAt: null,
        stars: 0,
        repoType: "github_app",
        installationId: installation.id,
        githubRepoId: repo.id,
      });
    } finally {
      setLoadingRepoId(null);
    }
  }

  if (error) {
    const alert = (
      <FormAlert id={errorId} className="rounded-[12px] p-5">
        {error}
      </FormAlert>
    );
    if (!errorAction) return alert;
    // The action is next to the message, not part of the announced alert.
    return (
      <div className="grid gap-3">
        {alert}
        <div>
          <Button variant="outline" onClick={connectGithub}>
            {errorAction}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <section className="@container overflow-hidden rounded-[12px] border bg-card">
      {!loading && (
        <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
          <div>
            <p className="text-sm font-semibold">@{installation.accountLogin}</p>
            <p className="text-xs text-muted-foreground">Pick a repository</p>
          </div>
          <div className="relative ml-auto max-w-full">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search repositories"
              placeholder="Search repos..."
              className="h-8 w-52 max-w-full pl-8 text-[12px]"
            />
          </div>
        </div>
      )}
      <FormAlert id={branchErrorId} className="m-4">
        {branchError}
      </FormAlert>
      {!loading && (
        <div className="hidden grid-cols-[1fr_110px_65px_110px_80px_24px] gap-[14px] border-b bg-muted/30 px-[18px] py-2 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground @2xl:grid">
          <span>Repository</span>
          <span>Language</span>
          <span>Stars</span>
          <span>Updated</span>
          <span>LOC</span>
          <span />
        </div>
      )}
      <div>
        {visibleRepos.map((repo) => (
          <RepoListRow
            key={repo.id}
            repo={{
              name: repo.nameWithOwner,
              language: "Unknown",
              stars: 0,
              loc: 0,
              updated: undefined,
              isPrivate: repo.private,
            }}
            onClick={() => void pickRepo(repo)}
          />
        ))}
        {/* Stays mounted: a region that mounts with its text is not announced. */}
        <div role="status" className="text-sm text-muted-foreground">
          {loading ? (
            <p className="p-5">
              <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
              Loading repositories...
            </p>
          ) : loadingRepoId ? (
            <p className="border-t px-4 py-3">
              <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
              Loading branches...
            </p>
          ) : visibleRepos.length === 0 ? (
            <p className="px-4 py-8">No repositories found.</p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
