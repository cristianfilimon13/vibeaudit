import type { Metadata } from "next";
import { cache } from "react";

import { auth } from "@/lib/auth";
import { layoutTitle } from "@/lib/document-title";
import { DOMAIN_META } from "@/lib/domain-labels";
import { prisma } from "@/lib/prisma";

/**
 * Document titles for the project subtree. The root layout adds the
 * "· VibeAudit" suffix through its title template, so a route only names
 * itself: "Findings · Run 2026-11-25 · Acme API".
 *
 * Every layout on the path asks for the project name; `cache` makes that one
 * lookup per request. The lookup is scoped to the signed-in user, like the
 * project layout's own.
 */
const projectNameForTitle = cache(async (projectSlug: string): Promise<string | null> => {
  const session = await auth();
  if (!session?.user) return null;
  const project = await prisma.project.findFirst({
    where: { slug: projectSlug, userId: session.user.id, deletedAt: null },
    select: { name: true },
  });
  return project?.name ?? null;
});

/**
 * `parts` come before the project name, most specific first. An unknown
 * project gets no title here: the project layout answers it with a 404, and
 * the 404 keeps the root title. The layouts of the subtree use this too, so
 * the title passes the product template on to their child segments.
 */
export async function projectRouteMetadata(
  projectSlug: string,
  ...parts: string[]
): Promise<Metadata> {
  const name = await projectNameForTitle(projectSlug);
  if (!name) return {};
  return { title: layoutTitle([...parts, name].join(" · ")) };
}

export function runTitle(runSlug: string): string {
  return `Run ${runSlug}`;
}

// The URL carries the enum in lower case; the page upper-cases it the same way.
export function domainTitle(domain: string): string {
  const key = domain.toUpperCase();
  return DOMAIN_META[key]?.label ?? key;
}
