import type { Metadata } from "next";
import type { ReactNode } from "react";

import { projectRouteMetadata, runTitle } from "@/lib/route-titles";

type Params = { projectSlug: string; runASlug: string; runBSlug: string };

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>;
}): Promise<Metadata> {
  const { projectSlug, runASlug, runBSlug } = await params;
  return projectRouteMetadata(
    projectSlug,
    `Compare ${runTitle(runASlug)} and ${runTitle(runBSlug)}`
  );
}

export default function RunComparisonLayout({ children }: { children: ReactNode }) {
  return children;
}
