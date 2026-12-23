"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { PromptDomainCard } from "@/components/prompts/prompt-domain-card";
import { useProjectRoute } from "@/components/routing/project-route-provider";

interface PromptConfig {
  auditPromptId: string;
  domain: string;
  name: string;
  baseContent: string;
  adaptedContent: string | null;
  userContent: string | null;
}

type ConfigsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; configs: PromptConfig[] };

/**
 * The prompt rows from a prompt-configs response. Throws on an HTTP error and
 * on a body without a `data` array: neither one says the list is empty.
 */
async function readConfigs(res: Response): Promise<PromptConfig[]> {
  if (!res.ok) {
    throw new Error(`Prompt configs request failed (${res.status})`);
  }
  const body: unknown = await res.json();
  const data =
    body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) {
    throw new Error("Prompt configs response has an unexpected shape");
  }
  return data as PromptConfig[];
}

export default function PromptsClient() {
  const { projectId, projectSlug } = useProjectRoute();
  const [state, setState] = useState<ConfigsState>({ status: "loading" });
  // Retry bumps this to run the load effect again.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    fetch(`/api/projects/${projectId}/prompt-configs`)
      .then(readConfigs)
      .then((configs) => {
        if (alive) setState({ status: "ready", configs });
      })
      .catch(() => {
        // The failure becomes the visible error state with Retry.
        if (alive) setState({ status: "error" });
      });
    return () => {
      alive = false;
    };
  }, [projectId, attempt]);

  function retryLoad() {
    setState({ status: "loading" });
    setAttempt((n) => n + 1);
  }

  if (state.status === "loading") {
    return (
      <LoadingSkeleton label="Loading audit prompts" className="space-y-4">
        {[1, 2, 3].map((i) => (
          <div key={i} className="h-32 animate-pulse rounded-lg border bg-muted" />
        ))}
      </LoadingSkeleton>
    );
  }

  // The runner uses the custom prompt first, then the adapted one, then the
  // base template (src/lib/audit/runner.ts). No adapted content does not mean
  // every domain runs the base template.
  const noneAdapted =
    state.status === "ready" &&
    state.configs.length > 0 &&
    state.configs.every((config) => !config.adaptedContent);

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" asChild>
          <Link href={`/projects/${projectSlug}`} aria-label="Back to project">
            <ArrowLeft className="h-4 w-4" />
          </Link>
        </Button>
        <div>
          <h1 className="text-2xl font-bold">Audit Prompts</h1>
          <p className="text-sm text-muted-foreground">
            Customize audit prompts per domain
          </p>
        </div>
      </div>

      {state.status === "error" ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed p-8 text-center">
          <p role="alert" className="text-muted-foreground">
            Couldn&apos;t load prompts.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={retryLoad}>
            Retry
          </Button>
        </div>
      ) : state.configs.length === 0 ? (
        <div className="rounded-lg border border-dashed p-8 text-center">
          <p className="text-muted-foreground">
            {/* The seed never turns an existing prompt back on
                (src/lib/audit/seed-prompts.ts), so it alone cannot fix a
                prompt that was switched off. */}
            No active audit prompts. To load the 16 audit prompts, run{" "}
            <code className="font-mono">npm run db:seed</code>. The seed keeps a
            switched-off prompt off: to turn it back on, run{" "}
            <code className="font-mono">npm run db:studio</code> and set active to true
            on its AuditPrompt row.
          </p>
        </div>
      ) : (
        <>
          {noneAdapted && (
            <p className="rounded-lg border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
              No adapted prompts yet. Custom prompts take precedence; missing project
              prompts are generated when an audit starts.
            </p>
          )}
          <div className="space-y-4">
            {state.configs.map((config) => (
              <PromptDomainCard
                key={config.auditPromptId}
                projectId={projectId}
                auditPromptId={config.auditPromptId}
                domain={config.domain}
                name={config.name}
                baseContent={config.baseContent}
                adaptedContent={config.adaptedContent}
                initialUserContent={config.userContent}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
