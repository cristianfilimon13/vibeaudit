"use client";

import { formatKb } from "@/lib/format/bytes";
import type { PickedRepo } from "./repo-picker";

export function RepoPreview({ repo }: { repo: PickedRepo }) {
  const relativePush = repo.updatedAt ? formatRelative(repo.updatedAt) : "Unknown";
  const showWarn = repo.sizeKb > 512_000 && repo.sizeKb <= 2_097_152;
  const showError = repo.sizeKb > 2_097_152;

  return (
    <section className="rounded-[12px] border bg-card p-5">
      <div className="flex flex-col gap-2">
        <h2 className="text-lg font-semibold">{repo.nameWithOwner}</h2>
        <p className="font-mono text-[12px] text-muted-foreground">{repo.repoPath}</p>
      </div>
      <dl className="mt-4 grid gap-3 md:grid-cols-3">
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">Language</dt>
          <dd className="mt-1 text-sm font-medium">{repo.language ?? "Unknown"}</dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">Size</dt>
          <dd className="mt-1 text-sm font-medium">{formatKb(repo.sizeKb)}</dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">Last push</dt>
          <dd className="mt-1 text-sm font-medium">{relativePush}</dd>
        </div>
      </dl>
      {showWarn && (
        <div
          role="status"
          className="mt-4 rounded-[10px] border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200"
        >
          Large repository. Clone and indexing may take longer than usual.
        </div>
      )}
      {showError && (
        <div
          role="alert"
          className="mt-4 rounded-[10px] border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-800 dark:text-red-300"
        >
          Too large — pick a smaller repo or use a different branch.
        </div>
      )}
    </section>
  );
}

function formatRelative(iso: string) {
  const value = new Date(iso).getTime();
  if (Number.isNaN(value)) return "Unknown";
  const days = Math.round((Date.now() - value) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "1 day ago";
  if (days < 30) return `${days} days ago`;
  const months = Math.round(days / 30);
  return `${months} month${months === 1 ? "" : "s"} ago`;
}
