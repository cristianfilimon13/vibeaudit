"use client";

import { ChevronRight, FolderClosed } from "lucide-react";
import { cn } from "@/lib/utils";
import { LangDot } from "./lang-dot";

export interface RepoListRowData {
  name: string;
  language: string;
  stars?: number;
  loc: number;
  updated?: string;
  isPrivate?: boolean;
}

function formatLoc(loc: number) {
  return loc.toLocaleString("en-US");
}

export function RepoListRow({
  repo,
  onClick,
}: {
  repo: RepoListRowData;
  onClick?: () => void;
}) {
  const hasStars = typeof repo.stars === "number" && repo.stars > 0;
  // A dash reads as "none" only under its column header.
  const emptyCell = "hidden @2xl:inline";

  return (
    <button
      type="button"
      onClick={onClick}
      // Columns need 672px of list. Below that the name takes its own line and
      // the details wrap under it. The list sets the container.
      className="flex w-full flex-wrap items-center gap-x-[14px] gap-y-1 px-[18px] py-3 text-left transition hover:bg-muted/30 @2xl:grid @2xl:grid-cols-[1fr_110px_65px_110px_80px_24px]"
    >
      <span className="flex w-full min-w-0 items-center gap-2.5 @2xl:w-auto">
        <FolderClosed className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-[13px] font-semibold text-ink-1000 dark:text-ink-50">
            {repo.name}
          </span>
          {repo.isPrivate !== undefined && (
            <span className="font-mono text-[10px] text-muted-foreground">
              {repo.isPrivate ? "private" : "public"}
            </span>
          )}
        </span>
      </span>
      <span className="flex items-center gap-1.5 font-mono text-[11px] text-ink-700 dark:text-ink-300">
        <LangDot language={repo.language} />
        {repo.language}
      </span>
      <span
        className={cn(
          "font-mono text-[11.5px] text-ink-700 dark:text-ink-300",
          !hasStars && emptyCell
        )}
      >
        {hasStars ? `★ ${repo.stars}` : "—"}
      </span>
      <span
        className={cn(
          "font-mono text-[11.5px] text-muted-foreground",
          !repo.updated && emptyCell
        )}
      >
        {repo.updated ?? "—"}
      </span>
      <span className="text-right font-mono text-[11.5px] font-medium text-ink-1000 dark:text-ink-50">
        {formatLoc(repo.loc)}
        <span className="@2xl:hidden"> LOC</span>
      </span>
      <ChevronRight className="ml-auto h-3 w-3 text-muted-foreground @2xl:ml-0" />
    </button>
  );
}
