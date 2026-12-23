"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";
import { Input } from "@/components/ui/input";
import { RepoListRow } from "@/components/redesign/wizard/repo-list-row";
import { cn } from "@/lib/utils";

export interface PickedRepo {
  name: string;
  nameWithOwner: string;
  repoPath: string;
  defaultBranch: string;
  branchOptions?: string[];
  language: string | null;
  sizeKb: number;
  updatedAt: string | null;
  stars: number;
  repoType?: "filesystem" | "github_pat" | "github_app";
  installationId?: string;
  githubRepoId?: string;
}

interface DiscoverRepoItem {
  nameWithOwner: string;
  stars: number;
  updatedAt: string | null;
  defaultBranch: string;
  language: string | null;
  sizeKb: number;
  archived?: boolean;
  private?: boolean;
}

interface DiscoverRepoResponse {
  repos: DiscoverRepoItem[];
  hasMore: boolean;
}

export function RepoPicker({
  onPick,
}: {
  onPick: (repo: PickedRepo) => void;
}) {
  const [repos, setRepos] = useState<DiscoverRepoItem[]>([]);
  const [org, setOrg] = useState("");
  const [query, setQuery] = useState("");
  const [inputValue, setInputValue] = useState("");
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [noToken, setNoToken] = useState(false);
  const [pastedUrl, setPastedUrl] = useState("");
  const [addingUrl, setAddingUrl] = useState(false);
  // A toast fades. Each error also stays on screen, announced, next to what
  // failed: the repository list or the URL field.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const loadErrorId = useId();
  const urlErrorId = useId();
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handle = window.setTimeout(() => {
      setQuery(inputValue.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(handle);
  }, [inputValue]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    async function loadRepos() {
      setLoading(true);
      setLoadError(null);
      try {
        const params = new URLSearchParams({ page: String(page) });
        if (query) params.set("q", query);
        if (org) params.set("org", org);

        const res = await fetch(`/api/projects/discover/github?${params.toString()}`, {
          signal: controller.signal,
        });
        const data = (await res.json()) as DiscoverRepoResponse | { error?: string; code?: string };

        if (!active) return;
        if (!res.ok) {
          if ("code" in data && data.code === "NO_GITHUB_TOKEN") {
            setNoToken(true);
            setRepos([]);
            setHasMore(false);
            return;
          }
          const message = ("error" in data && data.error) || "Could not load repositories";
          setLoadError(message);
          toast.error(message);
          return;
        }

        setNoToken(false);
        const nextRepos = (data as DiscoverRepoResponse).repos;
        setRepos((current) => (page === 1 ? nextRepos : [...current, ...nextRepos]));
        setHasMore((data as DiscoverRepoResponse).hasMore);
      } catch (error) {
        if ((error as Error).name !== "AbortError") {
          setLoadError("Could not load repositories");
          toast.error("Could not load repositories");
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void loadRepos();
    return () => {
      active = false;
      controller.abort();
    };
  }, [org, page, query]);

  useEffect(() => {
    if (!hasMore || !loadMoreRef.current) return;
    const node = loadMoreRef.current;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) setPage((current) => current + 1);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, repos.length]);

  const orgs = useMemo(() => {
    const unique = new Set(
      repos.map((repo) => repo.nameWithOwner.split("/")[0]).filter(Boolean)
    );
    return [...unique].sort((a, b) => a.localeCompare(b));
  }, [repos]);

  function pickRepo(repo: DiscoverRepoItem) {
    const [owner, repoName] = repo.nameWithOwner.split("/");
    onPick({
      name: repoName ?? repo.nameWithOwner,
      nameWithOwner: repo.nameWithOwner,
      repoPath: `https://github.com/${owner}/${repoName ?? ""}`,
      defaultBranch: repo.defaultBranch,
      language: repo.language,
      sizeKb: repo.sizeKb,
      updatedAt: repo.updatedAt,
      stars: repo.stars,
      repoType: "github_pat",
    });
  }

  function showUrlError(message: string) {
    setUrlError(message);
    toast.error(message);
  }

  async function addFromUrl() {
    const trimmed = pastedUrl.trim();
    setUrlError(null);
    if (!/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+?(\.git)?$/i.test(trimmed)) {
      showUrlError("Enter a valid GitHub repository URL");
      return;
    }

    setAddingUrl(true);
    try {
      const res = await fetch("/api/projects/discover/detect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "url", target: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showUrlError(data.error || "Could not inspect repository URL");
        return;
      }

      const parts = trimmed.replace(/\.git$/i, "").split("/");
      const owner = parts.at(-2) ?? "";
      const repoName = parts.at(-1) ?? data.name ?? trimmed;
      onPick({
        name: data.name ?? repoName,
        nameWithOwner: owner && repoName ? `${owner}/${repoName}` : repoName,
        repoPath: trimmed.replace(/\.git$/i, ""),
        defaultBranch: data.branches?.[0] ?? "main",
        language: data.languages?.[0]?.name ?? null,
        sizeKb: data.sizeKb ?? 0,
        updatedAt: null,
        stars: 0,
        repoType: "github_pat",
      });
    } catch {
      showUrlError("Could not reach repository — check your network and try again");
    } finally {
      setAddingUrl(false);
    }
  }

  const tabBase =
    "px-3 py-1.5 rounded-[6px] font-mono text-[11px] font-medium transition-colors";

  return (
    <section className="@container overflow-hidden rounded-[12px] border bg-card">
      {/* Tabs + search */}
      <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-3">
        <button
          type="button"
          aria-pressed={org === ""}
          onClick={() => { setOrg(""); setPage(1); }}
          className={cn(
            tabBase,
            org === ""
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          All
        </button>
        {orgs.slice(0, 4).map((o) => (
          <button
            key={o}
            type="button"
            aria-pressed={org === o}
            onClick={() => { setOrg(o); setPage(1); }}
            className={cn(
              tabBase,
              org === o
                ? "bg-muted text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {o}
          </button>
        ))}
        <div className="relative ml-auto max-w-full">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            aria-label="Search repositories"
            placeholder="Search repos..."
            className="h-8 w-52 max-w-full pl-8 text-[12px]"
          />
        </div>
      </div>

      {noToken ? (
        <div className="rounded-[10px] border border-amber-500/40 bg-amber-500/5 m-4 p-4 text-sm">
          <p className="font-medium">Connect GitHub to see your repos</p>
          <Link href="/settings" className="mt-2 inline-flex text-amber-700 underline dark:text-amber-400">
            Open settings
          </Link>
        </div>
      ) : (
        <>
          {/* Table header */}
          <div className="hidden grid-cols-[1fr_110px_65px_110px_80px_24px] gap-[14px] border-b bg-muted/30 px-[18px] py-2 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground @2xl:grid">
            <span>Repository</span>
            <span>Language</span>
            <span>Stars</span>
            <span>Updated</span>
            <span>LOC</span>
            <span />
          </div>

          {/* Rows */}
          <div>
            <FormAlert id={loadErrorId} className="m-4">
              {loadError}
            </FormAlert>
            {repos.map((repo) => (
              <RepoListRow
                key={`${repo.nameWithOwner}-${repo.defaultBranch}`}
                repo={{
                  name: repo.nameWithOwner,
                  language: repo.language ?? "Unknown",
                  stars: repo.stars,
                  loc: repo.sizeKb,
                  updated: repo.updatedAt ? shortRelativeDate(repo.updatedAt) : undefined,
                  isPrivate: repo.private,
                }}
                onClick={() => pickRepo(repo)}
              />
            ))}
            {/* Stays mounted: a region that mounts with its text is not announced. */}
            <div role="status" className="text-sm text-muted-foreground">
              {loading ? (
                <p className="px-4 py-6">Loading repositories…</p>
              ) : repos.length === 0 && !loadError ? (
                <p className="px-4 py-8">No repositories found.</p>
              ) : null}
            </div>
            <div ref={loadMoreRef} />
          </div>
        </>
      )}

      {/* OR PASTE URL separator */}
      <div className="flex items-center gap-3 border-t px-5 py-3">
        <div className="h-px flex-1 bg-border" />
        <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
          Or paste URL
        </span>
        <div className="h-px flex-1 bg-border" />
      </div>

      {/* URL paste section */}
      <div className="px-5 pb-5">
        <div className="flex flex-wrap gap-2">
          <Input
            value={pastedUrl}
            onChange={(e) => {
              setPastedUrl(e.target.value);
              setUrlError(null);
            }}
            placeholder="https://github.com/org/repo"
            aria-label="GitHub repository URL"
            aria-invalid={urlError ? true : undefined}
            aria-describedby={urlError ? urlErrorId : undefined}
            className="min-w-40 flex-1"
          />
          <Button type="button" onClick={addFromUrl} disabled={addingUrl}>
            {addingUrl ? "Checking…" : "Detect & continue"}
          </Button>
        </div>
        <FormAlert id={urlErrorId} className="mt-3">
          {urlError}
        </FormAlert>
      </div>
    </section>
  );
}

function shortRelativeDate(iso: string) {
  const deltaDays = Math.round((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (deltaDays <= 0) return "today";
  if (deltaDays === 1) return "yesterday";
  if (deltaDays < 7) return `${deltaDays} days ago`;
  const weeks = Math.floor(deltaDays / 7);
  if (weeks === 1) return "1 week ago";
  if (weeks < 5) return `${weeks} weeks ago`;
  const months = Math.floor(deltaDays / 30);
  if (months === 1) return "1 month ago";
  return `${months} months ago`;
}
