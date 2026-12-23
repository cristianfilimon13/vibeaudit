import type { Metadata } from "next";
import type { ReactNode } from "react";

import { projectRouteMetadata } from "@/lib/route-titles";

type Params = { projectSlug: string };

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>;
}): Promise<Metadata> {
  const { projectSlug } = await params;
  return projectRouteMetadata(projectSlug, "Accepted risks");
}

export default function AcceptedRisksLayout({ children }: { children: ReactNode }) {
  return children;
}
