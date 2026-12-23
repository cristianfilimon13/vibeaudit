"use client";

import { cn } from "@/lib/utils";

export type SortDir = "asc" | "desc" | null;

export function SortHeader({
  label,
  dir,
  onToggle,
  align = "left",
  className,
}: {
  label: React.ReactNode;
  dir: SortDir;
  onToggle: () => void;
  align?: "left" | "right";
  className?: string;
}) {
  const active = dir !== null;
  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        "inline-flex items-center gap-1 font-mono text-[9.5px] uppercase tracking-[0.08em] transition-colors",
        align === "right" ? "justify-end" : "justify-start",
        active
          ? "text-ink-800 dark:text-ink-200"
          : "text-muted-foreground hover:text-foreground",
        className
      )}
    >
      <span>{label}</span>
      {dir !== null && (
        <>
          <span aria-hidden="true" className="text-[9px] leading-none">
            {dir === "asc" ? "▲" : "▼"}
          </span>
          <span className="sr-only">
            {dir === "asc" ? ", sorted ascending" : ", sorted descending"}
          </span>
        </>
      )}
    </button>
  );
}
