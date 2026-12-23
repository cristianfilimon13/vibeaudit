"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";

export function DuplicateBanner({
  existingSlug,
  existingName,
  repoPath,
  onConfirm,
}: {
  existingSlug: string;
  existingName: string;
  repoPath: string;
  onConfirm: () => void;
}) {
  return (
    <div role="alert" className="rounded-[12px] border border-amber-500/40 bg-amber-500/10 p-4">
      <p className="text-sm font-medium">
        {existingName} already uses {repoPath}.
      </p>
      <div className="mt-3 flex flex-wrap gap-3">
        <Button asChild variant="outline">
          <Link href={`/projects/${existingSlug}`}>Open existing →</Link>
        </Button>
        <Button type="button" onClick={onConfirm}>
          Create anyway
        </Button>
      </div>
    </div>
  );
}
