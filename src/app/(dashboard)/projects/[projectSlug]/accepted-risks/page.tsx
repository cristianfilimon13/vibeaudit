"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { AcceptedRiskCard } from "@/components/accepted-risks/accepted-risk-card";
import {
  AcceptedRiskForm,
  type AcceptedRisk,
} from "@/components/accepted-risks/accepted-risk-form";
import { useProjectRoute } from "@/components/routing/project-route-provider";

export default function AcceptedRisksPage() {
  const { projectId, projectSlug } = useProjectRoute();
  const [risks, setRisks] = useState<AcceptedRisk[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    fetch(`/api/projects/${projectId}/accepted-risks`)
      .then((res) => res.json())
      .then((data) => setRisks(data.data ?? []))
      .finally(() => setLoading(false));
  }, [projectId]);

  function handleCreated(risk: AcceptedRisk) {
    setRisks((prev) => [...prev, risk]);
  }

  function handleUpdated(updated: AcceptedRisk) {
    setRisks((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  }

  function handleDeleted(arId: string) {
    setRisks((prev) => prev.filter((r) => r.arId !== arId));
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" asChild>
            <Link href={`/projects/${projectSlug}`} aria-label="Back to project">
              <ArrowLeft className="h-4 w-4" />
            </Link>
          </Button>
          <div>
            <h1 className="text-2xl font-bold">Accepted Risks</h1>
            <p className="text-sm text-muted-foreground">
              Findings acknowledged as acceptable for this project
            </p>
          </div>
        </div>
        <Button onClick={() => setCreateOpen(true)} size="sm">
          <Plus className="mr-2 h-4 w-4" />
          Add Risk
        </Button>
      </div>

      {loading ? (
        <LoadingSkeleton label="Loading accepted risks" className="space-y-3">
          {[1, 2].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-lg border bg-muted" />
          ))}
        </LoadingSkeleton>
      ) : risks.length === 0 ? (
        <div className="rounded-lg border border-dashed p-8 text-center">
          <p className="text-muted-foreground">
            No accepted risks yet. Use &quot;Add Risk&quot; to document findings
            that are acknowledged and accepted.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {risks.map((risk) => (
            <AcceptedRiskCard
              key={risk.id}
              projectId={projectId}
              risk={risk}
              onUpdated={handleUpdated}
              onDeleted={handleDeleted}
            />
          ))}
        </div>
      )}

      <AcceptedRiskForm
        projectId={projectId}
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSaved={handleCreated}
      />
    </div>
  );
}
