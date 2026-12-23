"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";

/**
 * Slug→cuid resolution for the `/projects/[projectSlug]` subtree.
 *
 * The server layout (`projects/[projectSlug]/layout.tsx`) resolves the project
 * slug to its cuid once (scoped to the authenticated user) and loads the
 * project's run slug↔id maps. Client pages read the cuid from here instead of
 * from `useParams()`, so every `/api/...` call keeps using the internal id while
 * URLs stay slug-based.
 */
interface ProjectRouteContextValue {
  projectId: string;
  projectSlug: string;
  /** runSlug → runId (cuid). */
  runSlugToId: Record<string, string>;
  /** runId (cuid) → runSlug. */
  runIdToSlug: Record<string, string>;
  /**
   * False when the instance has no GitHub App (the GITHUB_APP_* settings are
   * not set). No GitHub sign-in exists then, so a refusal offers none.
   */
  githubAppEnabled: boolean;
}

const ProjectRouteContext = createContext<ProjectRouteContextValue | null>(null);

export interface ProjectRouteProviderProps extends ProjectRouteContextValue {
  children: ReactNode;
}

export function ProjectRouteProvider({
  projectId,
  projectSlug,
  runSlugToId,
  runIdToSlug,
  githubAppEnabled,
  children,
}: ProjectRouteProviderProps) {
  const value = useMemo<ProjectRouteContextValue>(
    () => ({ projectId, projectSlug, runSlugToId, runIdToSlug, githubAppEnabled }),
    [projectId, projectSlug, runSlugToId, runIdToSlug, githubAppEnabled]
  );

  return (
    <ProjectRouteContext.Provider value={value}>
      {children}
    </ProjectRouteContext.Provider>
  );
}

export interface UseProjectRoute {
  projectId: string;
  projectSlug: string;
  /** Resolve a run slug to its cuid; `undefined` when the slug is unknown (→ `notFound()`). */
  resolveRunId: (runSlug: string | undefined) => string | undefined;
  /** Resolve a run cuid to its slug; `undefined` when the id is unknown. */
  resolveRunSlug: (runId: string | undefined) => string | undefined;
  /** False when the instance has no GitHub App: a refusal then offers no GitHub sign-in. */
  githubAppEnabled: boolean;
}

export function useProjectRoute(): UseProjectRoute {
  const ctx = useContext(ProjectRouteContext);
  if (!ctx) {
    throw new Error("useProjectRoute must be used within ProjectRouteProvider");
  }
  const { projectId, projectSlug, runSlugToId, runIdToSlug, githubAppEnabled } = ctx;
  return {
    projectId,
    projectSlug,
    githubAppEnabled,
    resolveRunId: (runSlug) => (runSlug ? runSlugToId[runSlug] : undefined),
    resolveRunSlug: (runId) => (runId ? runIdToSlug[runId] : undefined),
  };
}
