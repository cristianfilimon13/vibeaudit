import { ChevronRight, FolderGit2 } from "lucide-react";
import { notFound, redirect } from "next/navigation";
import { comparisonFixture, fixture, scenarios, type Scenario } from "@/../design-system/reference/domain-compare/fixture";
import { DomainCompareHeading, DomainCompareView } from "@/components/redesign/domain-compare/domain-compare-view";
import { BreadcrumbCrumb } from "@/components/redesign/primitives/breadcrumb-crumb";

const path = "/visual-harness/domain-compare";

function isScenario(value: unknown): value is Scenario {
  return scenarios.some((scenario) => scenario === value);
}

export default async function VisualHarnessPage({ searchParams }: {
  searchParams: Promise<{ older?: string; state?: string }>;
}) {
  if (process.env.NODE_ENV === "production") notFound();

  const { older, state } = await searchParams;
  const scenario = isScenario(state) ? state : "matched";
  const selectedOlderId = older === fixture.otherOlderId ? fixture.otherOlderId : fixture.defaultOlderId;
  const { history, data } = comparisonFixture(selectedOlderId, scenario);

  async function selectOlder(resultId: string) {
    "use server";
    if (process.env.NODE_ENV === "production") notFound();
    const newOlderId = resultId === fixture.otherOlderId ? fixture.otherOlderId : fixture.defaultOlderId;
    redirect(`${path}?${new URLSearchParams({ older: newOlderId, state: scenario })}`);
  }

  async function retry() {
    "use server";
    if (process.env.NODE_ENV === "production") notFound();
    redirect(`${path}?${new URLSearchParams({ older: selectedOlderId })}`);
  }

  return (
    <main className="stage-bg-v3 min-h-dvh px-4 pt-4 pb-12 md:px-6 md:pt-6" id="main">
      <div className="mx-auto max-w-[1100px] space-y-5">
        <div aria-label="Current project and audit run" className="flex flex-wrap items-center gap-1.5 border-b border-border/70 pb-3">
          <BreadcrumbCrumb><FolderGit2 className="size-3" aria-hidden="true" /> {fixture.projectLabel}</BreadcrumbCrumb>
          <ChevronRight className="size-3 text-muted-foreground" aria-hidden="true" />
          <BreadcrumbCrumb>{fixture.runLabel}</BreadcrumbCrumb>
        </div>
        <DomainCompareHeading domainLabel={fixture.domainLabel} />
        <DomainCompareView
          history={history}
          data={data}
          selectedOlderId={selectedOlderId}
          onSelectOlder={selectOlder}
          onRetry={retry}
          retrying={false}
        />
      </div>
    </main>
  );
}
