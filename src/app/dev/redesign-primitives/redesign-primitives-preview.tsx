"use client";

import {
  BigSeverityBar,
  BreadcrumbCrumb,
  FindingRow,
  GradePill,
  RunCard,
  ScoreTrend,
  Section,
  SeverityPill,
  SpiderChart,
  Toggle,
} from "@/components/redesign";

const severityCounts = {
  info: 4,
  low: 8,
  medium: 5,
  high: 2,
  critical: 1,
};

const domains = [
  "Security",
  "Architecture",
  "Performance",
  "Testing",
  "Business Rules",
  "Dependencies",
  "DevOps",
  "Code Quality",
  "API Docs",
  "Accessibility",
  "Error Handling",
  "Data Management",
  "Scalability",
  "Integrations",
  "Logging",
  "System Guide",
].map((label, index) => ({
  id: label,
  label,
  score: 55 + ((index * 7) % 42),
}));

export function RedesignPrimitivesPreview() {
  return (
    <main className="min-h-screen space-y-6 bg-background p-6">
      <div>
        <h1 className="text-2xl font-semibold">Redesign primitives</h1>
        <p className="text-sm text-muted-foreground">
          Barebones QA surface for the dashboard foundation components.
        </p>
      </div>

      <Section title="Grade pills">
        <div className="flex flex-wrap items-center gap-4">
          {(["A", "B", "C", "D", "F"] as const).map((grade) => (
            <div key={grade} className="flex items-center gap-2">
              <GradePill grade={grade} size="sm" />
              <GradePill grade={grade} size="md" />
              <GradePill grade={grade} size="lg" />
              <GradePill grade={grade} size="xl" />
            </div>
          ))}
        </div>
      </Section>

      <Section title="Severity">
        <div className="space-y-4">
          <BigSeverityBar counts={severityCounts} height={16} showLegend />
          <BigSeverityBar counts={{}} height={11} showLegend />
          <div className="flex flex-wrap gap-2">
            {Object.entries(severityCounts).map(([severity, count]) => (
              <SeverityPill key={severity} severity={severity} count={count} />
            ))}
          </div>
        </div>
      </Section>

      <div className="grid gap-6 xl:grid-cols-2">
        <Section title="Spider chart">
          <SpiderChart
            current={domains}
            previous={domains.map((domain, index) => ({
              ...domain,
              score: 48 + ((index * 9) % 38),
            }))}
            compare
            score={82}
            grade="B"
          />
        </Section>
        <Section title="Score trend">
          <ScoreTrend
            runs={Array.from({ length: 9 }).map((_, index) => ({
              id: String(index),
              runNumber: index + 1,
              score: 62 + ((index * 6) % 28),
            }))}
          />
        </Section>
      </div>

      <Section title="Run cards and crumbs">
        <div className="grid gap-4 md:grid-cols-2">
          <RunCard
            selected
            run={{
              id: "run-14",
              runNumber: 14,
              date: "2025-12-20T00:00:00.000Z",
              grade: "B",
              score: 84,
              findings: 20,
              duration: "12m",
              current: true,
              severityCounts,
            }}
          />
          <div className="flex flex-wrap items-start gap-2">
            <BreadcrumbCrumb variant="branch">main</BreadcrumbCrumb>
            <BreadcrumbCrumb variant="new">NEW</BreadcrumbCrumb>
            <BreadcrumbCrumb variant="pulse">run #14 just finished</BreadcrumbCrumb>
            <Toggle checked onChange={() => {}} aria-label="Preview switch" />
          </div>
        </div>
      </Section>

      <Section title="Finding row">
        <FindingRow
          expanded
          onToggle={() => {}}
          finding={{
            id: "H-01",
            severity: "HIGH",
            title: "SQL query built from request input",
            description:
              "The route accepts unescaped input and passes it into a raw query.",
            codeSnippet: "- prisma.$queryRawUnsafe(req.body.user_id)",
            suggestion: "+ prisma.user.findUnique({ where: { id: userId } })",
            scoreImpact: 8,
            history: [
              { run: "Run #13", status: "Still open" },
              { run: "Run #14", status: "Open" },
            ],
          }}
        />
      </Section>
    </main>
  );
}
