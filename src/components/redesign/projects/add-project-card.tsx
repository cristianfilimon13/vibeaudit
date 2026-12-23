"use client";

import Link from "next/link";
import { Plus } from "lucide-react";

export function AddProjectCard({ href = "/projects/new" }: { href?: string }) {
  return (
    <Link
      href={href}
      className="group flex h-full min-h-[220px] flex-col items-center justify-center gap-2.5 rounded-[10px] border-[1.5px] border-dashed border-ink-300 bg-transparent text-muted-foreground transition-colors hover:border-amber-500 hover:text-foreground dark:border-ink-700"
    >
      <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-ink-100 text-ink-700 transition-colors group-hover:bg-amber-500 group-hover:text-ink-1000 dark:bg-ink-800 dark:text-ink-300">
        <Plus className="h-4 w-4" />
      </span>
      <span className="text-sm font-medium">Add project</span>
      <span className="font-mono text-[10.5px] tracking-[0.04em]">
        filesystem · github
      </span>
    </Link>
  );
}
