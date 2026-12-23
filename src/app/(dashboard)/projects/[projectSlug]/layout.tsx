import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { auth } from "@/lib/auth";
import { isGithubAppEnabled } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { projectRouteMetadata } from "@/lib/route-titles";
import { ProjectRouteProvider } from "@/components/routing/project-route-provider";

/**
 * Single slug→cuid resolution point for the whole project subtree.
 *
 * Resolves the project slug to its cuid (scoped to the authenticated user) and
 * loads the project's run slug↔id maps once, exposing them to client pages via
 * `ProjectRouteProvider`. The API stays on cuid; URLs stay on slugs. An unknown
 * project slug (stale cuid bookmark, post-rename) → standard 404.
 */
const MAX_RUNS_IN_MAP = 2000;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ projectSlug: string }>;
}): Promise<Metadata> {
  const { projectSlug } = await params;
  return projectRouteMetadata(projectSlug);
}

export default async function ProjectSlugLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ projectSlug: string }>;
}) {
  const { projectSlug } = await params;

  // The dashboard layout already redirects unauthenticated users; this is a
  // defensive scope guard so the lookup is always userId-bound.
  const session = await auth();
  if (!session?.user) notFound();

  const project = await prisma.project.findFirst({
    where: { slug: projectSlug, userId: session.user.id, deletedAt: null },
    select: {
      id: true,
      slug: true,
      auditRuns: {
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        select: { id: true, slug: true },
        take: MAX_RUNS_IN_MAP,
      },
    },
  });

  if (!project || !project.slug) notFound();

  const runSlugToId: Record<string, string> = {};
  const runIdToSlug: Record<string, string> = {};
  for (const run of project.auditRuns) {
    if (!run.slug) continue;
    runSlugToId[run.slug] = run.id;
    runIdToSlug[run.id] = run.slug;
  }

  return (
    <ProjectRouteProvider
      projectId={project.id}
      projectSlug={project.slug}
      runSlugToId={runSlugToId}
      runIdToSlug={runIdToSlug}
      githubAppEnabled={isGithubAppEnabled()}
    >
      {children}
    </ProjectRouteProvider>
  );
}
