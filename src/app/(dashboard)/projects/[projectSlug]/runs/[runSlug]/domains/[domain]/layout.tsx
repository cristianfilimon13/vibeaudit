import type { Metadata } from "next";
import type { ReactNode } from "react";

import { domainTitle, projectRouteMetadata, runTitle } from "@/lib/route-titles";

type Params = { projectSlug: string; runSlug: string; domain: string };

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>;
}): Promise<Metadata> {
  const { projectSlug, runSlug, domain } = await params;
  return projectRouteMetadata(projectSlug, domainTitle(domain), runTitle(runSlug));
}

export default function DomainLayout({ children }: { children: ReactNode }) {
  return children;
}
