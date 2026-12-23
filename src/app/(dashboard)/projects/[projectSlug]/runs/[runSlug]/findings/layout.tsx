import type { Metadata } from "next";
import type { ReactNode } from "react";

import { projectRouteMetadata, runTitle } from "@/lib/route-titles";

type Params = { projectSlug: string; runSlug: string };

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>;
}): Promise<Metadata> {
  const { projectSlug, runSlug } = await params;
  return projectRouteMetadata(projectSlug, "Findings", runTitle(runSlug));
}

export default function RunFindingsLayout({ children }: { children: ReactNode }) {
  return children;
}
