import { notFound } from "next/navigation";
import { LayoutGrid, List, Plus, Search } from "lucide-react";
import {
  fixture,
  type MobileShellFixtureProject,
} from "@/../design-system/reference/mobile-shell/fixture";
import { MobileNav } from "@/components/layout/mobile-nav";
import { SourceLink } from "@/components/redesign/chrome/source-link";
import { EffortBadge } from "@/components/redesign/primitives/effort-badge";
import { GradePill } from "@/components/redesign/primitives/grade-pill";
import { BigSeverityBar } from "@/components/redesign/primitives/severity-bar";
import { SeverityPill } from "@/components/redesign/primitives/severity-pill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { aggregateSeverityCounts } from "@/lib/redesign/aggregate-severity";
import { severityCells } from "@/lib/redesign/severity";

// Dev-only visual harness for the mobile shell:
// design-system/reference/mobile-shell/. It renders the production
// MobileNav with its tray open, in the dashboard layout's column (MobileNav,
// then <main>, then the source footer), above a static Projects page built
// from the fixture. No fetch, no session, no database.
export default function VisualHarnessPage() {
  if (process.env.NODE_ENV === "production") notFound();

  const aggregate = aggregateSeverityCounts(
    fixture.projects.map((project) => project.severityCounts)
  );

  return (
    <div className="stage-bg-v3 flex h-screen bg-background">
      <div className="flex min-w-0 flex-1 flex-col">
        <MobileNav
          user={fixture.user}
          initialOpen={fixture.initialOpen}
          pathname={fixture.pathname}
        />
        <main id="main" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
          <div className="space-y-6">
            <div>
              <h1 className="text-3xl font-semibold tracking-tight-2">{fixture.page.title}</h1>
              <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
                {fixture.page.meta}
              </p>
            </div>

            <section className="rounded-[12px] border bg-card p-5">
              <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
                <h2 className="text-base font-semibold tracking-tight-2">
                  {fixture.page.summaryTitle}
                </h2>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {fixture.page.summaryMeta}
                </span>
              </div>
              <BigSeverityBar counts={aggregate} height={16} showLegend />
            </section>

            <div className="flex flex-col gap-3">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  readOnly
                  aria-label="Search projects"
                  placeholder={fixture.page.searchPlaceholder}
                  className="pl-9 font-mono"
                />
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" size="sm">
                  <LayoutGrid className="h-3.5 w-3.5" />
                  Cards
                </Button>
                <Button type="button" size="sm" variant="outline">
                  <List className="h-3.5 w-3.5" />
                  Table
                </Button>
                <Button type="button" size="sm">
                  <Plus className="h-3.5 w-3.5" />
                  New project
                </Button>
              </div>
            </div>

            <div className="grid gap-4">
              {fixture.projects.map((project) => (
                <ProjectCard key={project.name} project={project} />
              ))}
            </div>
          </div>
        </main>
        <SourceLink href={fixture.sourceUrl} />
      </div>
    </div>
  );
}

// The Projects card's look (RedesignProjectCard), static: the real card reads
// the active-runs context, which polls the API.
function ProjectCard({ project }: { project: MobileShellFixtureProject }) {
  return (
    <div className="flex min-h-[220px] flex-col rounded-[10px] border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="t-h3 truncate">{project.name}</div>
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            {project.repoPath}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <GradePill grade={project.grade} size="md" className="shrink-0" />
          <EffortBadge effort={project.cleanupEffort} size="md" />
        </div>
      </div>
      <BigSeverityBar counts={project.severityCounts} height={11} className="mt-4" />
      <div className="mt-3 flex flex-wrap gap-1.5">
        {severityCells(project.severityCounts).map((cell) => (
          <SeverityPill key={cell.severity} severity={cell.severity} count={cell.count} />
        ))}
      </div>
      <div className="mt-auto flex items-center justify-between border-t pt-3 font-mono text-[11px] text-muted-foreground">
        <span>{project.branch}</span>
        <span>{project.findingCount} findings</span>
        <span>{project.lastCompletedOn}</span>
      </div>
    </div>
  );
}
